// DAG 子智能体标准执行器协议适配器（Executor Adapter）
// 职责：将 DagEngine 的 work-order 与自愈 diagnose/patch 节点桥接到外部 Agent CLI（claude/codex）或 JSON stdio 进程。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import roleRegistry from '../kernel/role-registry.cjs';
import { quoteCommandArg } from '../kernel/quote-command-arg.mjs';
import { scrubSecrets, deepScrubSecrets } from './ticket-router.mjs';
import { getGitStatusPaths, symmetricDiffPaths } from './dag/exec.mjs';
import { buildWorkflowChildEnv, resolveMcpToolPolicyPath } from './child-env.mjs';
import { normalizeModelFamily } from '../governance/agent-gateway.mjs';
import { applySchedulingPolicy, DEFAULT_SCHEDULING } from './scheduling-policy.mjs';

export { buildWorkflowChildEnv, resolveMcpToolPolicyPath };

const { resolveCanonicalRole } = roleRegistry;

export const AGENT_EXEC_PROTOCOL = 'flow-kit-agent-exec/v1';
export const DISPATCH_CONFIG_REL = path.join('.agents', 'config', 'dispatch.json');

const DEFAULT_DISPATCH_CONFIG = Object.freeze({
  version: 1,
  maxParallel: 2,
  reportBudgetChars: 500,
  workOrderContextBudgetChars: 1200,
  roles: {
    triage: { role: 'judgment', tier: 'pro', agent: 'pr-adjudicator' },
    draft: { role: 'judgment', tier: 'pro', agent: 'test-designer' },
    implement: { role: 'code', tier: 'standard', agent: 'implementer' },
    fix: { role: 'code', tier: 'standard', agent: 'implementer' },
    review: { role: 'review', tier: 'pro', agent: 'independent-reviewer', heterogeneous: true },
    closeout: { role: 'judgment', tier: 'fast', agent: 'pr-verifier' },
    'deploy-prep': { role: 'judgment', tier: 'fast', agent: 'pr-verifier' },
  },
  tiers: {
    pro: { description: '强推理/长上下文模型，适合定级、架构设计、深度复核' },
    standard: { description: '标准编程模型，平衡吞吐与代码质量，适合功能实现与定向修复' },
    fast: { description: '轻量敏捷模型，低延迟低成本，适合表单勾验与产物校验' },
    local: { description: '本地部署或受限离线模型' },
  },
  reviewPolicy: {
    enforceHeterogeneous: false,
    requireDualReviewLevels: ['L3'],
  },
  queuePolicy: {
    maxActiveRuns: 3,
    enforceQueueBrake: false,
  },
  scheduling: DEFAULT_SCHEDULING,
  executors: {
    default: 'claude',
    byFamily: {
      claude: 'claude',
      openai: 'codex',
      gemini: 'gemini',
    },
    byRole: {},
  },
});

function createBadArgsError(message) {
  const err = new Error(message);
  err.code = 'BAD_ARGS';
  return err;
}

function normalizePosixRelList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const norm = item.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (norm && !seen.has(norm)) seen.add(norm);
  }
  return [...seen];
}

/**
 * 读取项目级 .agents/config/dispatch.json；缺失或损坏时回退至默认模板配置。
 */
export function loadDispatchConfig(target = process.cwd()) {
  const abs = path.join(path.resolve(target || process.cwd()), DISPATCH_CONFIG_REL);
  let loaded = null;
  if (fs.existsSync(abs)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        loaded = parsed;
      }
    } catch {
      loaded = null;
    }
  }
  if (!loaded) {
    return {
      ...DEFAULT_DISPATCH_CONFIG,
      roles: { ...DEFAULT_DISPATCH_CONFIG.roles },
      tiers: { ...DEFAULT_DISPATCH_CONFIG.tiers },
      reviewPolicy: { ...DEFAULT_DISPATCH_CONFIG.reviewPolicy },
      queuePolicy: { ...DEFAULT_DISPATCH_CONFIG.queuePolicy },
      scheduling: { ...DEFAULT_DISPATCH_CONFIG.scheduling, estimates: { ...DEFAULT_DISPATCH_CONFIG.scheduling.estimates } },
    };
  }
  return {
    ...DEFAULT_DISPATCH_CONFIG,
    ...loaded,
    reportBudgetChars: Number(loaded.reportBudgetChars) > 0
      ? Number(loaded.reportBudgetChars)
      : DEFAULT_DISPATCH_CONFIG.reportBudgetChars,
    workOrderContextBudgetChars: Number(loaded.workOrderContextBudgetChars) > 0
      ? Number(loaded.workOrderContextBudgetChars)
      : DEFAULT_DISPATCH_CONFIG.workOrderContextBudgetChars,
    roles: {
      ...DEFAULT_DISPATCH_CONFIG.roles,
      ...(loaded.roles && typeof loaded.roles === 'object' ? loaded.roles : {}),
    },
    tiers: {
      ...DEFAULT_DISPATCH_CONFIG.tiers,
      ...(loaded.tiers && typeof loaded.tiers === 'object' ? loaded.tiers : {}),
    },
    reviewPolicy: {
      ...DEFAULT_DISPATCH_CONFIG.reviewPolicy,
      ...(loaded.reviewPolicy && typeof loaded.reviewPolicy === 'object' ? loaded.reviewPolicy : {}),
    },
    queuePolicy: {
      ...DEFAULT_DISPATCH_CONFIG.queuePolicy,
      ...(loaded.queuePolicy && typeof loaded.queuePolicy === 'object' ? loaded.queuePolicy : {}),
    },
    scheduling: {
      ...DEFAULT_DISPATCH_CONFIG.scheduling,
      ...(loaded.scheduling && typeof loaded.scheduling === 'object' ? loaded.scheduling : {}),
      estimates: {
        ...DEFAULT_DISPATCH_CONFIG.scheduling.estimates,
        ...(loaded.scheduling?.estimates && typeof loaded.scheduling.estimates === 'object' ? loaded.scheduling.estimates : {}),
      },
    },
    executors: {
      default: loaded.executors && typeof loaded.executors === 'object' && Object.prototype.hasOwnProperty.call(loaded.executors, 'default')
        ? loaded.executors.default
        : DEFAULT_DISPATCH_CONFIG.executors.default,
      byFamily: {
        ...DEFAULT_DISPATCH_CONFIG.executors.byFamily,
        ...(loaded.executors?.byFamily && typeof loaded.executors.byFamily === 'object' ? loaded.executors.byFamily : {}),
      },
      byRole: {
        ...DEFAULT_DISPATCH_CONFIG.executors.byRole,
        ...(loaded.executors?.byRole && typeof loaded.executors.byRole === 'object' ? loaded.executors.byRole : {}),
      },
    },
  };
}

/**
 * 基于规范角色名与 dispatch.json 解析节点的模型档位与报告预算。
 */
export function resolveNodeDispatchMeta(node = {}, dispatchConfig = DEFAULT_DISPATCH_CONFIG) {
  const cfg = dispatchConfig && typeof dispatchConfig === 'object' ? dispatchConfig : DEFAULT_DISPATCH_CONFIG;
  const canonicalRole = resolveCanonicalRole(node?.role || 'coder') || 'coder';
  const entries = cfg.roles && typeof cfg.roles === 'object' ? Object.entries(cfg.roles) : [];

  let matchedStage = null;
  let matchedRule = null;
  for (const [stageKey, rule] of entries) {
    if (!rule || typeof rule !== 'object') continue;
    const ruleCanonical = resolveCanonicalRole(rule.agent || '');
    if (ruleCanonical === canonicalRole) {
      matchedStage = stageKey;
      matchedRule = rule;
      break;
    }
  }

  let fallbackTier = 'standard';
  if (canonicalRole === 'architect' || canonicalRole === 'reviewer' || canonicalRole === 'independent-reviewer' || canonicalRole === 'pr-adjudicator') {
    fallbackTier = 'pro';
  } else if (canonicalRole === 'pr-verifier' || canonicalRole === 'ui-verifier' || canonicalRole === 'governor') {
    fallbackTier = 'fast';
  }

  return {
    canonicalRole,
    stage: matchedStage,
    tier: matchedRule?.tier || fallbackTier,
    agent: matchedRule?.agent || canonicalRole,
    heterogeneous: Boolean(matchedRule?.heterogeneous || canonicalRole === 'independent-reviewer'),
    reportBudgetChars: Number(cfg.reportBudgetChars) || 500,
    workOrderContextBudgetChars: Number(cfg.workOrderContextBudgetChars) || 1200,
  };
}

/**
 * 从文本中提取最后一个合法 JSON 对象（支持纯 JSON 或 Markdown ```json ... ``` 代码块）。
 */
export function extractJsonPayload(rawText) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    return rawText;
  }
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  try {
    const direct = JSON.parse(trimmed);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) return direct;
  } catch {
    // 非纯 JSON，尝试提取 fenced code block 或首尾花括号段
  }

  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const candidate = fenceMatches[i][1].trim();
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      // 继续尝试更早代码块
    }
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      return null;
    }
  }

  return null;
}

function toFiniteNum(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function normalizeUsageObject(raw, fallbackCostUsd = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const cost = toFiniteNum(fallbackCostUsd);
    return cost !== null ? { costUsd: cost } : null;
  }

  const inputTokens = toFiniteNum(
    raw.inputTokens
    ?? raw.input_tokens
    ?? raw.promptTokens
    ?? raw.prompt_tokens
    ?? raw.promptTokenCount
    ?? raw.prompt,
  );
  const outputTokens = toFiniteNum(
    raw.outputTokens
    ?? raw.output_tokens
    ?? raw.completionTokens
    ?? raw.completion_tokens
    ?? raw.candidatesTokenCount
    ?? raw.candidates,
  );
  const cacheReadTokens = toFiniteNum(
    raw.cacheReadTokens
    ?? raw.cache_read_input_tokens
    ?? raw.cached_input_tokens
    ?? raw.cached
    ?? raw.cachedContentTokenCount,
  );
  const cacheCreationTokens = toFiniteNum(
    raw.cacheCreationTokens
    ?? raw.cache_creation_input_tokens,
  );
  const explicitTotal = toFiniteNum(
    raw.totalTokens
    ?? raw.total_tokens
    ?? raw.totalTokenCount
    ?? raw.total,
  );
  const computedTotal = explicitTotal !== null
    ? explicitTotal
    : (inputTokens !== null || outputTokens !== null
      ? (inputTokens || 0) + (outputTokens || 0) + (cacheReadTokens || 0) + (cacheCreationTokens || 0)
      : null);
  const costUsd = toFiniteNum(
    raw.costUsd
    ?? raw.cost_usd
    ?? raw.total_cost_usd
    ?? raw.totalCostUsd
    ?? fallbackCostUsd,
  );

  const out = {};
  if (inputTokens !== null) out.inputTokens = inputTokens;
  if (outputTokens !== null) out.outputTokens = outputTokens;
  if (computedTotal !== null) out.totalTokens = computedTotal;
  if (costUsd !== null) out.costUsd = costUsd;
  return Object.keys(out).length > 0 ? out : null;
}

function mergeUsageObjects(primary, fallback) {
  if (!primary && !fallback) return null;
  const merged = {
    ...(fallback || {}),
    ...(primary || {}),
  };
  if (merged.totalTokens === undefined && (merged.inputTokens !== undefined || merged.outputTokens !== undefined)) {
    merged.totalTokens = (merged.inputTokens || 0) + (merged.outputTokens || 0);
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

/**
 * 从 Claude Code / OpenAI Codex / Gemini CLI 的外层 JSON 或 JSONL 输出中提取真实 Token 与费用用量。
 */
export function extractProviderUsage(kind, rawStdout, outerPayload = null) {
  const outer = outerPayload !== undefined && outerPayload !== null
    ? outerPayload
    : extractJsonPayload(rawStdout);

  const lowerKind = String(kind || '').toLowerCase();

  if (lowerKind === 'gemini') {
    if (outer?.usageMetadata && typeof outer.usageMetadata === 'object') {
      return normalizeUsageObject(outer.usageMetadata, outer.cost_usd ?? outer.total_cost_usd);
    }
    const models = outer?.stats?.models;
    if (models && typeof models === 'object' && !Array.isArray(models)) {
      let inputSum = 0;
      let outputSum = 0;
      let totalSum = 0;
      let hasAny = false;
      for (const m of Object.values(models)) {
        const t = m?.tokens;
        if (!t || typeof t !== 'object') continue;
        const p = toFiniteNum(t.prompt ?? t.input ?? t.input_tokens);
        const c = toFiniteNum(t.candidates ?? t.output ?? t.output_tokens);
        const tot = toFiniteNum(t.total ?? t.total_tokens);
        if (p !== null || c !== null || tot !== null) {
          hasAny = true;
          inputSum += p || 0;
          outputSum += c || 0;
          totalSum += tot !== null ? tot : ((p || 0) + (c || 0));
        }
      }
      if (hasAny) {
        return normalizeUsageObject({
          inputTokens: inputSum,
          outputTokens: outputSum,
          totalTokens: totalSum,
          costUsd: outer?.stats?.costUsd ?? outer?.cost_usd ?? outer?.total_cost_usd,
        });
      }
    }
  }

  if (lowerKind === 'codex' && typeof rawStdout === 'string') {
    const lines = rawStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let inputSum = 0;
    let outputSum = 0;
    let cachedSum = 0;
    let totalSum = 0;
    let costSum = 0;
    let hasCost = false;
    let matchedEvents = 0;
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;
      if (ev.usage && typeof ev.usage === 'object') {
        const norm = normalizeUsageObject(ev.usage, ev.cost_usd ?? ev.total_cost_usd);
        if (norm) {
          matchedEvents += 1;
          inputSum += norm.inputTokens || 0;
          outputSum += norm.outputTokens || 0;
          cachedSum += toFiniteNum(ev.usage.cached_input_tokens ?? ev.usage.cache_read_input_tokens) || 0;
          totalSum += norm.totalTokens ?? ((norm.inputTokens || 0) + (norm.outputTokens || 0));
          if (norm.costUsd !== undefined) {
            costSum += norm.costUsd;
            hasCost = true;
          }
        }
      }
    }
    if (matchedEvents > 0) {
      return {
        inputTokens: inputSum + cachedSum,
        outputTokens: outputSum,
        totalTokens: totalSum,
        ...(hasCost ? { costUsd: Math.round(costSum * 1e6) / 1e6 } : {}),
      };
    }
  }

  if (outer && typeof outer === 'object') {
    const outerCost = outer.total_cost_usd ?? outer.cost_usd ?? outer.costUsd ?? null;
    if (outer.usage && typeof outer.usage === 'object') {
      return normalizeUsageObject(outer.usage, outerCost);
    }
    if (outer.usageMetadata && typeof outer.usageMetadata === 'object') {
      return normalizeUsageObject(outer.usageMetadata, outerCost);
    }
    if (toFiniteNum(outerCost) !== null) {
      return normalizeUsageObject({}, outerCost);
    }
  }

  return null;
}

function extractCodexJsonlText(rawStdout) {
  if (typeof rawStdout !== 'string') return null;
  const lines = rawStdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let lastText = null;
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (typeof ev.ok === 'boolean' || typeof ev.summary === 'string') {
      return JSON.stringify(ev);
    }
    const candidate = ev?.item?.text ?? ev?.message?.content ?? ev?.text ?? ev?.output_text;
    if (typeof candidate === 'string' && candidate.trim()) {
      lastText = candidate;
    }
  }
  return lastText;
}

/**
 * 归一化子智能体执行回执（fail-closed：无法解析合法 JSON 对象一律视为失败）。
 */
export function normalizeAgentReceipt(
  rawOrText,
  { exitCode = 0, stderr = '', reportBudgetChars = 500, fallbackUsage = null } = {},
) {
  const parsed = extractJsonPayload(rawOrText);
  const cleanStderr = typeof stderr === 'string' ? scrubSecrets(stderr) : '';
  const budget = Math.max(1, Number(reportBudgetChars) || 500);
  const normalizedFallbackUsage = normalizeUsageObject(fallbackUsage);

  if (!parsed) {
    return {
      ok: false,
      exitCode,
      error: cleanStderr
        ? `Agent executor failed without valid JSON receipt (exitCode=${exitCode}): ${cleanStderr.slice(0, 400)}`
        : `Agent executor did not return a valid JSON receipt (exitCode=${exitCode})`,
      stderr: cleanStderr,
      touchedFiles: [],
      artifacts: [],
      evidence: {},
      principleReceipts: [],
      ...(normalizedFallbackUsage ? { usage: normalizedFallbackUsage } : {}),
      receiptMetrics: {
        summaryChars: 0,
        reportBudgetChars: budget,
        overReportBudget: false,
      },
    };
  }

  const summary = typeof parsed.summary === 'string'
    ? scrubSecrets(parsed.summary.trim())
    : '';
  const summaryChars = summary.length;
  const touchedFiles = normalizePosixRelList(parsed.touchedFiles);
  const artifacts = Array.isArray(parsed.artifacts) ? deepScrubSecrets(parsed.artifacts) : [];
  const evidence = parsed.evidence && typeof parsed.evidence === 'object' && !Array.isArray(parsed.evidence)
    ? deepScrubSecrets(parsed.evidence)
    : {};
  const principleReceipts = Array.isArray(parsed.principleReceipts) ? deepScrubSecrets(parsed.principleReceipts) : [];
  const diff = typeof parsed.diff === 'string' ? scrubSecrets(parsed.diff) : null;
  const outputs = parsed.outputs && typeof parsed.outputs === 'object' && !Array.isArray(parsed.outputs)
    ? deepScrubSecrets(parsed.outputs)
    : {};
  const parsedUsage = normalizeUsageObject(
    parsed.usage,
    parsed.total_cost_usd ?? parsed.cost_usd ?? parsed.costUsd,
  );
  const usage = mergeUsageObjects(parsedUsage, normalizedFallbackUsage);

  const ok = typeof parsed.ok === 'boolean'
    ? (exitCode === 0 && parsed.ok && !parsed.rejected && !parsed.suspended)
    : (exitCode === 0 && !parsed.rejected && !parsed.suspended && !parsed.error);
  const receiptError = parsed.error
    ? scrubSecrets(String(parsed.error))
    : (parsed.ok === true && exitCode !== 0
      ? `Agent executor reported ok=true but exited with exitCode=${exitCode}`
      : null);

  return {
    ok,
    exitCode,
    summary,
    touchedFiles,
    artifacts,
    evidence,
    principleReceipts,
    ...(diff !== null ? { diff } : {}),
    outputs,
    ...(usage ? { usage } : {}),
    rejected: Boolean(parsed.rejected),
    ...(parsed.rejection ? { rejection: deepScrubSecrets(parsed.rejection) } : {}),
    suspended: Boolean(parsed.suspended),
    ...(parsed.reason ? { reason: scrubSecrets(String(parsed.reason)) } : {}),
    ...(receiptError ? { error: receiptError } : {}),
    ...(cleanStderr ? { stderr: cleanStderr } : {}),
    ...(typeof parsed.output === 'string' ? { output: scrubSecrets(parsed.output) } : {}),
    receiptMetrics: {
      summaryChars,
      reportBudgetChars: budget,
      overReportBudget: summaryChars > budget,
    },
  };
}

/**
 * 解析单个 --executor 规格字符串（支持 claude | codex | gemini | cmd:<command> | stdio:<command>）。
 */
export function parseExecutorSpec(spec) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw createBadArgsError('Executor spec is required (expected: claude | codex | gemini | cmd:<command>)');
  }
  const trimmed = spec.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'claude') return { kind: 'claude' };
  if (lower === 'codex') return { kind: 'codex' };
  if (lower === 'gemini') return { kind: 'gemini' };
  if (lower.startsWith('cmd:') || lower.startsWith('stdio:')) {
    const prefixLen = lower.startsWith('cmd:') ? 4 : 6;
    const command = trimmed.slice(prefixLen).trim();
    if (!command) {
      throw createBadArgsError(`Executor spec '${trimmed}' is missing a command after prefix`);
    }
    return { kind: 'json-stdio', command };
  }
  throw createBadArgsError(`Unsupported executor spec '${trimmed}' (expected: claude | codex | gemini | cmd:<command>)`);
}

function normalizeExecutorRoutingObject(rawObj) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw createBadArgsError('Executor routing configuration must be an object');
  }
  const resolvedDefault = rawObj.default ? parseExecutorSpec(String(rawObj.default)) : null;
  const byFamily = {};
  if (rawObj.byFamily && typeof rawObj.byFamily === 'object' && !Array.isArray(rawObj.byFamily)) {
    for (const [familyKey, targetSpec] of Object.entries(rawObj.byFamily)) {
      if (!targetSpec) continue;
      const fam = normalizeModelFamily(familyKey);
      if (!fam || fam === 'unknown') {
        throw createBadArgsError(`Invalid model family key '${familyKey}' in executor routing`);
      }
      byFamily[fam] = parseExecutorSpec(String(targetSpec));
    }
  }
  const byRole = {};
  if (rawObj.byRole && typeof rawObj.byRole === 'object' && !Array.isArray(rawObj.byRole)) {
    for (const [roleKey, targetSpec] of Object.entries(rawObj.byRole)) {
      if (!targetSpec) continue;
      const canonical = resolveCanonicalRole(roleKey) || String(roleKey || '').toLowerCase().trim();
      if (!canonical) {
        throw createBadArgsError(`Invalid role key '${roleKey}' in executor routing`);
      }
      byRole[canonical] = parseExecutorSpec(String(targetSpec));
    }
  }
  if (!resolvedDefault && Object.keys(byFamily).length === 0 && Object.keys(byRole).length === 0) {
    throw createBadArgsError('Executor routing configuration must specify at least one route (default, byFamily, or byRole)');
  }
  return {
    mode: 'routing',
    default: resolvedDefault,
    byFamily,
    byRole,
  };
}

/**
 * 解析执行器或跨模型族路由表：
 * 支持单执行器、'auto'（读取 dispatch.json executors）、路由对象、以及映射串（如 claude=claude,openai=codex,gemini=gemini）。
 */
export function parseExecutorRouting(specOrConfig, { dispatchConfig = null } = {}) {
  if (specOrConfig && typeof specOrConfig === 'object' && !Array.isArray(specOrConfig)) {
    return normalizeExecutorRoutingObject(specOrConfig);
  }
  if (typeof specOrConfig !== 'string' || !specOrConfig.trim()) {
    throw createBadArgsError('Executor spec is required (expected: claude | codex | gemini | auto | cmd:<command> | <family>=<spec>,...)');
  }
  const trimmed = specOrConfig.trim();
  const lower = trimmed.toLowerCase();

  if (lower === 'auto') {
    const cfgExecutors = dispatchConfig?.executors;
    if (!cfgExecutors || typeof cfgExecutors !== 'object') {
      throw createBadArgsError("Executor 'auto' requires an 'executors' section in .agents/config/dispatch.json");
    }
    return normalizeExecutorRoutingObject(cfgExecutors);
  }

  // 单条外部命令执行器优先识别，避免命令内出现 '=' 或 ',' 时被误拆为路由表
  if (lower.startsWith('cmd:') || lower.startsWith('stdio:')) {
    return {
      mode: 'single',
      default: parseExecutorSpec(trimmed),
      byFamily: {},
      byRole: {},
    };
  }

  if (trimmed.includes('=')) {
    const delimiter = trimmed.includes(';') ? ';' : ',';
    const parts = trimmed.split(delimiter).map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw createBadArgsError(`Invalid executor routing spec '${trimmed}'`);
    }
    let resolvedDefault = null;
    const byFamily = {};
    const byRole = {};

    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx <= 0 || eqIdx === part.length - 1) {
        throw createBadArgsError(`Malformed executor route segment '${part}' (expected <family|role:name|default>=<spec>)`);
      }
      const rawKey = part.slice(0, eqIdx).trim();
      const rawTarget = part.slice(eqIdx + 1).trim();
      const targetSpec = parseExecutorSpec(rawTarget);
      const keyLower = rawKey.toLowerCase();

      if (keyLower === 'default' || keyLower === '*') {
        resolvedDefault = targetSpec;
      } else if (keyLower.startsWith('role:')) {
        const roleName = rawKey.slice(5).trim();
        const canonical = resolveCanonicalRole(roleName) || roleName.toLowerCase();
        if (!canonical) {
          throw createBadArgsError(`Empty role name in executor route '${part}'`);
        }
        byRole[canonical] = targetSpec;
      } else {
        const fam = normalizeModelFamily(rawKey);
        if (!fam || fam === 'unknown') {
          throw createBadArgsError(`Invalid model family '${rawKey}' in executor route '${part}'`);
        }
        byFamily[fam] = targetSpec;
      }
    }

    return {
      mode: 'routing',
      default: resolvedDefault,
      byFamily,
      byRole,
    };
  }

  return {
    mode: 'single',
    default: parseExecutorSpec(trimmed),
    byFamily: {},
    byRole: {},
  };
}

/**
 * 按优先级解析节点生效的执行器：node.executor > byRole > byFamily > default（未命中时 fail-closed）。
 */
export function resolveNodeExecutor(node = {}, routing = null, dispatchMeta = null) {
  const canonicalRole = dispatchMeta?.canonicalRole || resolveCanonicalRole(node?.role || 'coder') || 'coder';
  const model = node?.model ? String(node.model).trim() : null;
  const modelFamily = model ? normalizeModelFamily(model) : 'unknown';

  if (node?.executor) {
    try {
      const parsedSpec = parseExecutorSpec(String(node.executor));
      return {
        ok: true,
        parsedSpec,
        matchedBy: 'node',
        modelFamily,
        model,
        role: canonicalRole,
      };
    } catch (err) {
      return {
        ok: false,
        code: err.code || 'BAD_ARGS',
        error: err.message,
        modelFamily,
        model,
        role: canonicalRole,
      };
    }
  }

  if (routing?.byRole && Object.prototype.hasOwnProperty.call(routing.byRole, canonicalRole)) {
    return {
      ok: true,
      parsedSpec: routing.byRole[canonicalRole],
      matchedBy: 'role',
      modelFamily,
      model,
      role: canonicalRole,
    };
  }

  if (
    modelFamily !== 'unknown'
    && routing?.byFamily
    && Object.prototype.hasOwnProperty.call(routing.byFamily, modelFamily)
  ) {
    return {
      ok: true,
      parsedSpec: routing.byFamily[modelFamily],
      matchedBy: 'family',
      modelFamily,
      model,
      role: canonicalRole,
    };
  }

  if (routing?.default) {
    return {
      ok: true,
      parsedSpec: routing.default,
      matchedBy: 'default',
      modelFamily,
      model,
      role: canonicalRole,
    };
  }

  return {
    ok: false,
    code: 'NO_EXECUTOR_ROUTE',
    error: `No executor route configured for node '${node?.id || 'unknown'}' (role='${canonicalRole}', model='${model || 'none'}', family='${modelFamily}')`,
    modelFamily,
    model,
    role: canonicalRole,
  };
}

/**
 * 构造内置宿主 CLI（claude / codex / gemini）的非交互调用参数。
 */
export function buildHostCliInvocation(kind, { prompt = '', cwd = process.cwd(), model = null } = {}) {
  const modelFlag = model ? ['--model', String(model)] : [];
  if (kind === 'claude') {
    return {
      command: 'claude',
      args: ['-p', '--output-format', 'json', ...modelFlag],
      stdin: String(prompt || ''),
    };
  }
  if (kind === 'codex') {
    return {
      command: 'codex',
      args: ['exec', '-', '-C', path.resolve(cwd || process.cwd()), ...modelFlag],
      stdin: String(prompt || ''),
    };
  }
  if (kind === 'gemini') {
    return {
      command: 'gemini',
      args: ['--output-format', 'json', ...(model ? ['-m', String(model)] : [])],
      stdin: String(prompt || ''),
    };
  }
  throw createBadArgsError(`Unknown host CLI kind '${kind}'`);
}

/**
 * 异步执行带 stdin 的子进程，支持输出上限截断与超时进程树回收。
 */
export function runProcessWithStdin({
  command,
  args = [],
  shell = false,
  cwd = process.cwd(),
  env = process.env,
  stdinText = '',
  timeoutMs = 120000,
  maxOutputBytes = 2 * 1024 * 1024,
} = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      shell,
      windowsHide: true,
      env,
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let stdoutCapped = false;
    let stderrCapped = false;
    let timer = null;
    let forceKillTimer = null;
    let settleTimer = null;

    const capChunk = (chunk, usedBytes) => {
      const room = maxOutputBytes - usedBytes;
      if (room <= 0) return { text: '', bytes: 0, capped: true };
      const buf = Buffer.from(chunk, 'utf8');
      if (buf.length <= room) return { text: chunk, bytes: buf.length, capped: false };
      // 按完整字符边界裁切：半个多字节字符解码为 U+FFFD 会以 3 字节反超预算。
      let text = '';
      let bytes = 0;
      for (const ch of chunk) {
        const size = Buffer.byteLength(ch, 'utf8');
        if (bytes + size > room) break;
        text += ch;
        bytes += size;
      }
      return { text, bytes, capped: true };
    };

    const cleanupTimers = () => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (settleTimer) clearTimeout(settleTimer);
      timer = null;
      forceKillTimer = null;
      settleTimer = null;
    };

    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve(res);
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (stdoutCapped) return;
      const part = capChunk(chunk, stdoutBytes);
      stdout += part.text;
      stdoutBytes += part.bytes;
      stdoutCapped = part.capped;
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrCapped) return;
      const part = capChunk(chunk, stderrBytes);
      stderr += part.text;
      stderrBytes += part.bytes;
      stderrCapped = part.capped;
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32' && child.pid) {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
          killer.on('error', () => {});
          try {
            child.kill('SIGTERM');
          } catch {}
        } else if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {}
          forceKillTimer = setTimeout(() => {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {}
          }, 1000);
        } else {
          try {
            child.kill('SIGTERM');
          } catch {}
        }
        settleTimer = setTimeout(() => {
          finish({
            ok: false,
            exitCode: 124,
            stdout,
            stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim(),
            timedOut: true,
          });
        }, 1500);
      }, timeoutMs);
    }

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: 1,
        stdout,
        stderr: err.message,
        timedOut: false,
      });
    });

    child.on('close', (code) => {
      const exitCode = code ?? (timedOut ? 124 : 1);
      finish({
        ok: !timedOut && exitCode === 0,
        exitCode,
        stdout,
        stderr: timedOut ? `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim() : stderr,
        timedOut,
      });
    });

    if (child.stdin) {
      child.stdin.on('error', () => {});
      if (stdinText) child.stdin.write(stdinText);
      child.stdin.end();
    }
  });
}

function resolveEnvelopeKind(node, ctx) {
  if (ctx?.isHealingVerification) return 'verify';
  if (node?.action === 'resolve-conflict' || node?.meta?.conflictResolver) return 'resolve-conflict';
  if (node?.action === 'diagnose' || node?.meta?.healingPhase === 'DIAGNOSE') return 'diagnose';
  if (node?.action === 'patch' || node?.meta?.healingPhase === 'FIX') return 'patch';
  return 'work-order';
}

function formatHostPrompt(envelope) {
  const instruction = [
    `You are executing a flow-kit DAG node (${envelope.kind}) as role '${envelope.dispatch.canonicalRole}'.`,
    'Return ONLY a single JSON object matching the receipt contract:',
    '{"ok": boolean, "summary": string, "touchedFiles": string[], "artifacts": string[], "evidence": object, "principleReceipts": array, "rejected": boolean}',
    'Input work-order envelope JSON:',
    JSON.stringify(envelope, null, 2),
  ];
  return instruction.join('\n\n');
}

/**
 * 创建符合 DagEngine 契约的子智能体外部执行器适配器。
 */
export function createAgentExecutorAdapter(
  spec,
  { target = process.cwd(), timeoutMs = 120000, dispatchConfig = null, sandboxConfig = null } = {},
) {
  const absTarget = path.resolve(target || process.cwd());
  const effectiveDispatch = dispatchConfig || loadDispatchConfig(absTarget);
  const routing = parseExecutorRouting(spec, { dispatchConfig: effectiveDispatch });

  return async function agentExecutor(node, ctx = {}) {
    const cwd = path.resolve(ctx.cwd || ctx.worktree?.path || absTarget);
    const baseDispatchMeta = resolveNodeDispatchMeta(node, effectiveDispatch);
    const dispatchMeta = applySchedulingPolicy(node, baseDispatchMeta, ctx, effectiveDispatch.scheduling);
    const route = resolveNodeExecutor(node, routing, dispatchMeta);

    if (!route.ok) {
      return {
        ok: false,
        fatal: true,
        code: route.code,
        exitCode: 1,
        error: route.error,
        touchedFiles: [],
        artifacts: [],
        evidence: {},
        principleReceipts: [],
        executorMeta: {
          kind: null,
          matchedBy: null,
          modelFamily: route.modelFamily,
          model: node?.model || null,
        },
        receiptMetrics: {
          summaryChars: 0,
          reportBudgetChars: dispatchMeta.reportBudgetChars,
          overReportBudget: false,
        },
      };
    }

    const activeSpec = route.parsedSpec;
    const envelopeKind = resolveEnvelopeKind(node, ctx);

    const envelope = {
      protocol: AGENT_EXEC_PROTOCOL,
      kind: envelopeKind,
      runId: ctx.runId || null,
      target: absTarget,
      cwd,
      attempts: ctx.attempts || 1,
      node: {
        id: node.id,
        role: dispatchMeta.canonicalRole,
        action: node.action,
        title: node.title || null,
        command: node.command || null,
        model: node.model || null,
        executor: node.executor || null,
        meta: node.meta || null,
      },
      ticket: ctx.ticket || null,
      ...(ctx.healingPlan ? { healingPlan: ctx.healingPlan } : {}),
      ...(ctx.diagResult ? { diagResult: ctx.diagResult } : {}),
      dispatch: {
        ...dispatchMeta,
        executorKind: activeSpec.kind,
        matchedBy: route.matchedBy,
        modelFamily: route.modelFamily,
      },
    };

    const childEnv = buildWorkflowChildEnv({
      target: absTarget,
      baseEnv: process.env,
      executorKind: activeSpec.kind,
      sandboxConfig,
      extraEnv: {
        FLOW_KIT_DAG_RUN: String(ctx.runId || ''),
        FLOW_KIT_NODE_ID: String(node.id || ''),
        FLOW_KIT_NODE_ROLE: dispatchMeta.canonicalRole,
        FLOW_KIT_AGENT_ROLE: dispatchMeta.canonicalRole,
        FLOW_KIT_EXECUTOR_KIND: activeSpec.kind,
        ...(ctx.worktree?.path ? { FLOW_KIT_WORKTREE_PATH: path.resolve(ctx.worktree.path) } : {}),
      },
    });

    const trackGitBaseline = !ctx.worktree?.path;
    const beforeGit = trackGitBaseline ? await getGitStatusPaths(cwd) : { ok: false, paths: new Set() };

    let procRes;
    if (activeSpec.kind === 'json-stdio') {
      procRes = await runProcessWithStdin({
        command: activeSpec.command,
        args: [],
        shell: true,
        cwd,
        env: childEnv,
        stdinText: `${JSON.stringify(envelope)}\n`,
        timeoutMs,
      });
    } else {
      const invocation = buildHostCliInvocation(activeSpec.kind, {
        prompt: formatHostPrompt(envelope),
        cwd,
        model: node.model || null,
      });
      // win32 全局 claude/codex/gemini 是 .cmd shim，shell:false 无法解析；POSIX 保持数组 + shell:false 防注入。
      const useWinShell = process.platform === 'win32';
      procRes = await runProcessWithStdin({
        command: useWinShell
          ? [invocation.command, ...invocation.args].map(quoteCommandArg).join(' ')
          : invocation.command,
        args: useWinShell ? [] : invocation.args,
        shell: useWinShell,
        cwd,
        env: childEnv,
        stdinText: invocation.stdin,
        timeoutMs,
      });
    }

    const outer = extractJsonPayload(procRes.stdout);
    const providerUsage = extractProviderUsage(activeSpec.kind, procRes.stdout, outer);

    let rawReceiptInput = procRes.stdout;
    if (activeSpec.kind === 'claude') {
      if (outer && typeof outer.result === 'string' && outer.ok === undefined && outer.summary === undefined) {
        rawReceiptInput = outer.result;
      }
    } else if (activeSpec.kind === 'gemini') {
      if (outer && typeof outer.response === 'string' && outer.ok === undefined && outer.summary === undefined) {
        rawReceiptInput = outer.response;
      }
    } else if (activeSpec.kind === 'codex') {
      if (!outer || (outer.ok === undefined && outer.summary === undefined)) {
        const extracted = extractCodexJsonlText(procRes.stdout);
        if (extracted) rawReceiptInput = extracted;
      }
    }

    const receipt = normalizeAgentReceipt(rawReceiptInput, {
      exitCode: procRes.exitCode,
      stderr: procRes.stderr,
      reportBudgetChars: dispatchMeta.reportBudgetChars,
      fallbackUsage: providerUsage,
    });
    receipt.executorMeta = {
      kind: activeSpec.kind,
      matchedBy: route.matchedBy,
      modelFamily: route.modelFamily,
      model: node?.model || null,
      budgetDegraded: Boolean(dispatchMeta.budgetDegraded),
    };

    if (beforeGit.ok) {
      const afterGit = await getGitStatusPaths(cwd);
      if (afterGit.ok) {
        const diffFiles = symmetricDiffPaths(beforeGit.paths, afterGit.paths);
        receipt.touchedFiles = normalizePosixRelList([...receipt.touchedFiles, ...diffFiles]);
      }
    }

    return receipt;
  };
}
