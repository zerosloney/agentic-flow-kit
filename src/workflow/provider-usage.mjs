// 三模型族（claude/gemini/codex）provider usage 解析：从回执信封提取 token 与费用。
// 纯函数模块，不持有状态；由 agent-executor 与测试消费。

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

export function normalizeUsageObject(raw, fallbackCostUsd = null) {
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

export function mergeUsageObjects(primary, fallback) {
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

export function extractCodexJsonlText(rawStdout) {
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
