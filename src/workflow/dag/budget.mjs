import { isObject } from '../../kernel/is-object.mjs';

function invalidBudget(message) {
  const err = new Error(message);
  err.code = 'INVALID_DAG_DEFINITION';
  return err;
}

/**
 * 校验并规范化 Run 级硬预算配置（时长 / Token / 费用 + 降级比例）。
 */
export function normalizeBudgetConfig(rawBudget) {
  if (rawBudget === undefined || rawBudget === null) return null;
  if (!isObject(rawBudget)) {
    throw invalidBudget('DAG budget must be a JSON object');
  }

  const pickPositive = (val, field) => {
    if (val === undefined || val === null) return null;
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) {
      throw invalidBudget(`DAG budget.${field} must be a positive finite number`);
    }
    return num;
  };

  const maxDurationMs = pickPositive(rawBudget.maxDurationMs, 'maxDurationMs');
  const maxTokens = pickPositive(rawBudget.maxTokens, 'maxTokens');
  const maxCostUsd = pickPositive(rawBudget.maxCostUsd, 'maxCostUsd');

  if (maxDurationMs === null && maxTokens === null && maxCostUsd === null) {
    throw invalidBudget('DAG budget must specify at least one of maxDurationMs, maxTokens, or maxCostUsd');
  }

  let degradeAtRatio = 0.8;
  if (rawBudget.degradeAtRatio !== undefined && rawBudget.degradeAtRatio !== null) {
    const ratio = Number(rawBudget.degradeAtRatio);
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
      throw invalidBudget('DAG budget.degradeAtRatio must be within (0, 1]');
    }
    degradeAtRatio = ratio;
  }

  return {
    ...(maxDurationMs !== null ? { maxDurationMs } : {}),
    ...(maxTokens !== null ? { maxTokens } : {}),
    ...(maxCostUsd !== null ? { maxCostUsd } : {}),
    degradeAtRatio,
  };
}

/**
 * 创建或从快照恢复 Run 级预算消耗账本。
 */
export function createBudgetState(initial = null) {
  const src = isObject(initial) ? initial : {};
  const toNonNeg = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    tokensUsed: toNonNeg(src.tokensUsed),
    costUsd: toNonNeg(src.costUsd),
    durationMs: toNonNeg(src.durationMs),
    // 挂起累计时长（如人工审批等待）：不计入 maxDurationMs 活跃预算。
    pausedMs: toNonNeg(src.pausedMs),
    suspendedAt: typeof src.suspendedAt === 'string' && Number.isFinite(Date.parse(src.suspendedAt))
      ? new Date(Date.parse(src.suspendedAt)).toISOString()
      : null,
    degraded: Boolean(src.degraded),
    exceeded: Boolean(src.exceeded),
    exceededReasons: Array.isArray(src.exceededReasons) ? src.exceededReasons.map(String) : [],
    nodeUsage: isObject(src.nodeUsage) ? { ...src.nodeUsage } : {},
  };
}

function toIsoTimestamp(now) {
  if (now instanceof Date) {
    return Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString();
  }
  if (typeof now === 'number' && Number.isFinite(now)) {
    return new Date(now).toISOString();
  }
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) {
    return new Date(Date.parse(now)).toISOString();
  }
  return new Date().toISOString();
}

/**
 * 标记预算账本进入挂起暂停（幂等）：人工审批等挂起等待不应消耗 maxDurationMs。
 */
export function markBudgetSuspended(state, now = Date.now()) {
  if (!isObject(state)) return state;
  if (state.suspendedAt) return state;
  state.suspendedAt = toIsoTimestamp(now);
  return state;
}

/**
 * 标记预算账本恢复活跃（幂等）：把本次挂起时长累加进 pausedMs 并清除 suspendedAt。
 */
export function markBudgetResumed(state, now = Date.now()) {
  if (!isObject(state)) return state;
  const suspendedMs = typeof state.suspendedAt === 'string' ? Date.parse(state.suspendedAt) : NaN;
  state.suspendedAt = null;
  if (Number.isFinite(suspendedMs)) {
    const nowMs = Date.parse(toIsoTimestamp(now));
    if (Number.isFinite(nowMs)) {
      const pausedMs = Number.isFinite(state.pausedMs) && state.pausedMs >= 0 ? state.pausedMs : 0;
      state.pausedMs = pausedMs + Math.max(0, nowMs - suspendedMs);
    }
  }
  return state;
}

/**
 * 累加单个节点执行耗费的墙钟时间、Token 与费用。
 */
export function recordNodeBudgetUsage(budgetState, nodeId, { durationMs = 0, usage = null } = {}) {
  if (!budgetState || !nodeId) return budgetState;
  const dur = Number.isFinite(Number(durationMs)) && Number(durationMs) >= 0 ? Number(durationMs) : 0;
  let tokens = 0;
  let costUsd = 0;
  if (isObject(usage)) {
    if (Number.isFinite(Number(usage.totalTokens)) && Number(usage.totalTokens) >= 0) {
      tokens = Number(usage.totalTokens);
    } else {
      const inp = Number.isFinite(Number(usage.inputTokens)) && Number(usage.inputTokens) > 0 ? Number(usage.inputTokens) : 0;
      const out = Number.isFinite(Number(usage.outputTokens)) && Number(usage.outputTokens) > 0 ? Number(usage.outputTokens) : 0;
      tokens = inp + out;
    }
    if (Number.isFinite(Number(usage.costUsd)) && Number(usage.costUsd) >= 0) {
      costUsd = Number(usage.costUsd);
    }
  }

  budgetState.durationMs += dur;
  budgetState.tokensUsed += tokens;
  budgetState.costUsd += costUsd;
  const prev = isObject(budgetState.nodeUsage[nodeId])
    ? budgetState.nodeUsage[nodeId]
    : { durationMs: 0, tokens: 0, costUsd: 0 };
  budgetState.nodeUsage[nodeId] = {
    durationMs: prev.durationMs + dur,
    tokens: prev.tokens + tokens,
    costUsd: prev.costUsd + costUsd,
  };
  return budgetState;
}

/**
 * 实时评估预算水位，判定是否触发降级预警（degradeAtRatio）或硬熔断挂起（exceeded）。
 */
export function evaluateBudget(budgetConfig, budgetState, { startedAt = null, nowMs = Date.now() } = {}) {
  if (!budgetConfig) {
    return {
      enabled: false,
      exceeded: false,
      shouldDegrade: false,
      maxRatio: 0,
      reasons: [],
      elapsedMs: 0,
    };
  }
  const state = budgetState || createBudgetState();
  const parsedStart = startedAt ? Date.parse(startedAt) : NaN;
  // 挂起期间冻结活跃时钟：以 suspendedAt 作为评估基准；异常时间戳回退到 nowMs。
  let effectiveNow = nowMs;
  if (typeof state.suspendedAt === 'string') {
    const suspendedMs = Date.parse(state.suspendedAt);
    if (Number.isFinite(suspendedMs)) effectiveNow = suspendedMs;
  }
  const pausedMs = Number.isFinite(state.pausedMs) && state.pausedMs >= 0 ? state.pausedMs : 0;
  const elapsedMs = Number.isFinite(parsedStart)
    ? Math.max(0, effectiveNow - parsedStart - pausedMs)
    : state.durationMs;

  const ratios = [];
  const reasons = [];

  if (budgetConfig.maxDurationMs) {
    const r = elapsedMs / budgetConfig.maxDurationMs;
    ratios.push(r);
    if (r >= 1) reasons.push(`duration ${elapsedMs}ms >= maxDurationMs ${budgetConfig.maxDurationMs}ms`);
  }
  if (budgetConfig.maxTokens) {
    const r = state.tokensUsed / budgetConfig.maxTokens;
    ratios.push(r);
    if (r >= 1) reasons.push(`tokens ${state.tokensUsed} >= maxTokens ${budgetConfig.maxTokens}`);
  }
  if (budgetConfig.maxCostUsd) {
    const r = state.costUsd / budgetConfig.maxCostUsd;
    ratios.push(r);
    if (r >= 1) reasons.push(`costUsd ${state.costUsd} >= maxCostUsd ${budgetConfig.maxCostUsd}`);
  }

  const maxRatio = ratios.length > 0 ? Math.max(...ratios) : 0;
  const exceeded = reasons.length > 0;
  const shouldDegrade = !exceeded && maxRatio >= (budgetConfig.degradeAtRatio ?? 0.8);

  return {
    enabled: true,
    exceeded,
    shouldDegrade,
    maxRatio,
    reasons,
    elapsedMs,
    tokensUsed: state.tokensUsed,
    costUsd: state.costUsd,
    limits: budgetConfig,
  };
}

/**
 * 预算紧缩时将非关键节点的模型档位下调一档。
 */
export function degradeTier(tier) {
  if (tier === 'pro') return 'standard';
  if (tier === 'standard') return 'fast';
  return tier;
}
