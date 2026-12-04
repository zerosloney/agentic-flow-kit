import { parseDag } from './dag/definition.mjs';
import { degradeTier } from './dag/budget.mjs';

export const DEFAULT_SCHEDULING = Object.freeze({
  objective: 'balanced',
  estimates: {
    fast: { tokens: 4000, costUsd: 0.01, durationMs: 20000 },
    standard: { tokens: 12000, costUsd: 0.05, durationMs: 60000 },
    pro: { tokens: 24000, costUsd: 0.15, durationMs: 120000 },
    local: { tokens: 8000, costUsd: 0, durationMs: 90000 },
  },
});

const PROTECTED_ROLES = new Set(['reviewer', 'independent-reviewer', 'governor']);

function normalizeScheduling(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const objective = ['cost', 'latency', 'balanced'].includes(source.objective) ? source.objective : 'balanced';
  const estimates = { ...DEFAULT_SCHEDULING.estimates };
  for (const [tier, value] of Object.entries(source.estimates || {})) {
    if (!value || typeof value !== 'object') continue;
    estimates[tier] = {
      tokens: Number.isFinite(Number(value.tokens)) ? Number(value.tokens) : estimates[tier]?.tokens || 0,
      costUsd: Number.isFinite(Number(value.costUsd)) ? Number(value.costUsd) : estimates[tier]?.costUsd || 0,
      durationMs: Number.isFinite(Number(value.durationMs)) ? Number(value.durationMs) : estimates[tier]?.durationMs || 0,
    };
  }
  return { objective, estimates };
}

export function estimateNode(node, dispatchMeta, schedulingConfig = {}) {
  const cfg = normalizeScheduling(schedulingConfig);
  const tier = dispatchMeta?.tier || 'standard';
  const estimate = cfg.estimates[tier] || cfg.estimates.standard;
  const fanOut = node?.fanOut ? Math.max(1, Number(node.fanOut.maxItems) || 1) : 1;
  return {
    tier,
    tokens: estimate.tokens * fanOut,
    costUsd: estimate.costUsd * fanOut,
    durationMs: estimate.durationMs,
  };
}

export function applySchedulingPolicy(node, dispatchMeta, ctx = {}, schedulingConfig = {}) {
  const cfg = normalizeScheduling(schedulingConfig);
  const next = { ...dispatchMeta };
  const protectedRole = PROTECTED_ROLES.has(next.canonicalRole);
  const budgetDegraded = Boolean(ctx.budgetDegraded && !protectedRole);
  let tier = next.tier;
  let reason = 'balanced_default';

  if (budgetDegraded) {
    tier = degradeTier(tier);
    reason = 'budget_degraded';
  } else if (cfg.objective === 'cost' && !protectedRole) {
    if (tier === 'pro') tier = 'standard';
    else if (tier === 'standard') tier = 'fast';
    reason = 'cost_objective';
  } else if (cfg.objective === 'latency' && !ctx.budgetDegraded && !protectedRole) {
    if (tier === 'fast') tier = 'standard';
    else if (tier === 'standard') tier = 'pro';
    reason = 'latency_objective';
  }

  next.tier = tier;
  next.budgetDegraded = budgetDegraded;
  next.scheduling = {
    objective: cfg.objective,
    reason,
    ...estimateNode(node, { ...next, tier }, cfg),
  };
  return next;
}

function levelsFor(dag) {
  const levels = new Map();
  const groups = new Map();
  for (const id of dag.topologicalOrder) {
    const node = dag.nodeMap.get(id);
    const level = (node.dependsOn || []).reduce((max, dep) => Math.max(max, (levels.get(dep) || 0) + 1), 0);
    levels.set(id, level);
    if (!groups.has(level)) groups.set(level, []);
    groups.get(level).push(node);
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, nodes]) => nodes);
}

export function buildScheduleAdvice(spec, dispatchConfig = {}, { objective = null, resolveDispatchMeta = null } = {}) {
  const dag = parseDag(spec);
  const scheduling = normalizeScheduling({ ...dispatchConfig.scheduling, ...(objective ? { objective } : {}) });
  const nodes = [];
  let totalTokens = 0;
  let totalCostUsd = 0;
  let criticalPathMs = 0;
  const finishByNode = new Map();

  for (const group of levelsFor(dag)) {
    for (const node of group) {
      const meta = resolveDispatchMeta ? resolveDispatchMeta(node, dispatchConfig) : { tier: node.model ? 'pro' : 'standard', canonicalRole: node.role || 'worker' };
      const scheduled = applySchedulingPolicy(node, meta, {}, scheduling);
      const predecessorMs = (node.dependsOn || []).reduce((max, dep) => Math.max(max, finishByNode.get(dep) || 0), 0);
      const finishMs = predecessorMs + scheduled.scheduling.durationMs;
      finishByNode.set(node.id, finishMs);
      criticalPathMs = Math.max(criticalPathMs, finishMs);
      totalTokens += scheduled.scheduling.tokens;
      totalCostUsd += scheduled.scheduling.costUsd;
      nodes.push({
        id: node.id,
        role: node.role,
        tier: scheduled.tier,
        objective: scheduling.objective,
        reason: scheduled.scheduling.reason,
        estimatedTokens: scheduled.scheduling.tokens,
        estimatedCostUsd: Number(scheduled.scheduling.costUsd.toFixed(4)),
        estimatedDurationMs: scheduled.scheduling.durationMs,
        dependsOn: node.dependsOn || [],
      });
    }
  }

  return {
    objective: scheduling.objective,
    estimatedTokens: totalTokens,
    estimatedCostUsd: Number(totalCostUsd.toFixed(4)),
    estimatedCriticalPathMs: criticalPathMs,
    recommendedConcurrency: Math.max(1, Math.min(Number(dag.maxConcurrency) || 4, ...levelsFor(dag).map((group) => group.length))),
    nodes,
  };
}
