// Runtime Stats — 聚合 `.agents/cache/runtime/*.json` 的运行结果（零依赖）。
//
// 口径：
//   - 完成率分母只算已终止（done / stopped / blocked），running 单列。
//   - 时长 = finishedAt - startedAt；续跑包含挂起时间，仅作趋势，不当 SLA。
//   - verification 取最近一次验证的 mode（selected / full / fallback-full），无验证记 none。
//   - 只聚合已有状态，缺字段按 0/未知处理，不推测。
export function computeRuntimeStats(states, { now = Date.now() } = {}) {
  const list = (states || []).filter(Boolean);
  const byStatus = { done: 0, stopped: 0, blocked: 0, running: 0, other: 0 };
  const verification = { selected: 0, full: 0, 'fallback-full': 0, none: 0 };
  const stopReasons = new Map();
  const executors = new Map();
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
  const steps = { total: 0, max: 0 };
  const durations = [];
  const rows = [];

  for (const state of list) {
    const status = ['done', 'stopped', 'blocked', 'running'].includes(state.status) ? state.status : 'other';
    byStatus[status] += 1;
    const stepCount = Array.isArray(state.steps) ? state.steps.length : 0;
    steps.total += stepCount;
    steps.max = Math.max(steps.max, stepCount);
    const u = state.usage || {};
    const tokens = {
      input: Number(u.inputTokens) || 0,
      output: Number(u.outputTokens) || 0,
      total: Number(u.totalTokens) || (Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0),
      cost: Number(u.costUsd) || 0,
    };
    usage.inputTokens += tokens.input;
    usage.outputTokens += tokens.output;
    usage.totalTokens += tokens.total;
    usage.costUsd += tokens.cost;
    const mode = state.lastVerification?.mode || 'none';
    verification[mode in verification ? mode : 'none'] += 1;
    if (state.stopReason) stopReasons.set(state.stopReason, (stopReasons.get(state.stopReason) || 0) + 1);
    const executor = state.executor || 'unknown';
    const group = executors.get(executor) || { executor, runs: 0, done: 0, steps: 0, tokens: 0, costUsd: 0 };
    group.runs += 1;
    if (status === 'done') group.done += 1;
    group.steps += stepCount;
    group.tokens += tokens.total;
    group.costUsd += tokens.cost;
    executors.set(executor, group);
    const started = Date.parse(state.startedAt || '');
    const finished = Date.parse(state.finishedAt || '');
    const durationMs = Number.isFinite(started) && Number.isFinite(finished) && finished >= started ? finished - started : null;
    if (durationMs != null) durations.push(durationMs);
    rows.push({
      runId: state.runId || 'unknown',
      status,
      steps: stepCount,
      tokens: tokens.total,
      costUsd: tokens.cost,
      durationMs,
      verification: mode,
      stopReason: state.stopReason || null,
      executor,
    });
  }

  const finished = byStatus.done + byStatus.stopped + byStatus.blocked;
  const avg = (values) => (values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null);
  return {
    generatedAt: new Date(now).toISOString(),
    runs: rows.length,
    byStatus,
    finishedRuns: finished,
    passRate: finished ? Math.round((byStatus.done / finished) * 1000) / 10 : null,
    steps: { total: steps.total, max: steps.max, avg: avg(rows.map((r) => r.steps)) },
    usage,
    durationMs: { avg: avg(durations), max: durations.length ? Math.max(...durations) : null },
    verification,
    stopReasons: [...stopReasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    executors: [...executors.values()].sort((a, b) => b.runs - a.runs || a.executor.localeCompare(b.executor)),
    recent: rows.sort((a, b) => String(b.runId).localeCompare(String(a.runId))).slice(0, 20),
  };
}

export function renderRuntimeStats(stats) {
  const lines = [`# Runtime stats — ${stats.runs} runs`, ''];
  const rate = stats.passRate == null ? '—' : `${stats.passRate}%`;
  lines.push(`- 完成率: ${rate}（done ${stats.byStatus.done} / stopped ${stats.byStatus.stopped} / blocked ${stats.byStatus.blocked}；running ${stats.byStatus.running}）`);
  lines.push(`- steps: ${stats.steps.total}；avg ${stats.steps.avg ?? '—'}；max ${stats.steps.max}`);
  lines.push(`- tokens: ${stats.usage.totalTokens}；cost: ${stats.usage.costUsd} USD`);
  lines.push(`- duration: avg ${stats.durationMs.avg ?? '—'} ms；max ${stats.durationMs.max ?? '—'} ms`);
  lines.push(`- verification: selected ${stats.verification.selected} / full ${stats.verification.full} / fallback-full ${stats.verification['fallback-full']} / none ${stats.verification.none}`);
  if (stats.stopReasons.length) {
    lines.push(`- stop reasons: ${stats.stopReasons.map((r) => `${r.reason}×${r.count}`).join(', ')}`);
  }
  if (stats.executors.length) {
    lines.push('', '| executor | runs | done | steps | tokens | cost |');
    lines.push('|---|---|---|---|---|---|');
    for (const e of stats.executors) {
      lines.push(`| ${e.executor} | ${e.runs} | ${e.done} | ${e.steps} | ${e.tokens} | ${e.costUsd} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}
