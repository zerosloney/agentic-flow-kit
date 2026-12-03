import fs from 'node:fs';
import path from 'node:path';
import { DAG_RUNS_DIR_REL, RUN_STATUS, NODE_STATUS, readDagRun } from './dag-engine.mjs';
import { TicketRouter } from './ticket-router.mjs';
import { readSelfHealingRecords } from './self-healing.mjs';
import { readWorktreeRecords, MERGE_OUTCOME } from './worktree-arbiter.mjs';
import { extractWorkflowFactsFromDagRun } from '../governance/workflow-fact.mjs';

function listSortedDagRunSnapshots(target) {
  const runsDir = path.join(target, DAG_RUNS_DIR_REL);
  if (!fs.existsSync(runsDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (data && typeof data === 'object' && typeof data.runId === 'string') {
        runs.push(data);
      }
    } catch {
      // ignore corrupt snapshot file
    }
  }
  runs.sort((a, b) => String(a.updatedAt || a.startedAt || '').localeCompare(String(b.updatedAt || b.startedAt || '')));
  return runs;
}

/**
 * 聚合指定或最新 DAG Run 的运行、工单、自愈与 Worktree 合并事实，产出面向 CI 门禁的裁决报告
 */
export function evaluateDagRunForCi(target, { runId = null, strict = false } = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  let snap = null;

  if (runId) {
    snap = readDagRun(targetAbs, runId);
  } else {
    const runs = listSortedDagRunSnapshots(targetAbs);
    if (runs.length === 0) {
      return {
        ok: !strict,
        hasRuns: false,
        strict: Boolean(strict),
        verdict: strict ? 'FAIL' : 'SKIPPED',
        exitCode: strict ? 1 : 0,
        runId: null,
        pipeline: null,
        status: null,
        metrics: {
          nodesTotal: 0,
          nodesCompleted: 0,
          nodesFailed: 0,
          nodesRejected: 0,
          nodesAwaitingApproval: 0,
          nodesBlocked: 0,
          nodesSkipped: 0,
          nodesConditionalSkipped: 0,
          fanOutShards: 0,
          budgetTokens: 0,
          budgetCostUsd: 0,
          budgetDurationMs: 0,
          budgetDegraded: false,
          budgetExceeded: false,
          writeScopeConflicts: 0,
          tiaSkipped: 0,
          tiaIncremental: 0,
          ticketsTotal: 0,
          ticketsTruncated: 0,
          ticketsRejected: 0,
          selfHealAttempts: 0,
          selfHealRecovered: 0,
          worktreeMerges: 0,
          worktreeAutoMerged: 0,
          worktreeSemanticResolved: 0,
          worktreeConflicts: 0,
        },
        findings: strict
          ? [{
              severity: 'error',
              code: 'DAG_NO_RUNS',
              message: 'No DAG pipeline runs found in strict CI mode',
            }]
          : [],
      };
    }
    snap = runs[runs.length - 1];
  }

  const effectiveRunId = snap.runId;
  const nodes = Object.values(snap.nodes || {});
  const ticketRouter = new TicketRouter();
  const tickets = ticketRouter.listTicketsForRun(targetAbs, effectiveRunId);
  const healingRecords = readSelfHealingRecords(targetAbs, effectiveRunId);
  const worktreeLedger = readWorktreeRecords(targetAbs, effectiveRunId);

  const budgetState = snap.budget?.state || null;
  const writeScopeConflictsList = Array.isArray(snap.writeScopeConflicts) ? snap.writeScopeConflicts : [];
  const merges = worktreeLedger.merges || [];

  const metrics = {
    nodesTotal: nodes.length,
    nodesCompleted: nodes.filter((n) => n.status === NODE_STATUS.COMPLETED).length,
    nodesFailed: nodes.filter((n) => n.status === NODE_STATUS.FAILED).length,
    nodesRejected: nodes.filter((n) => n.status === NODE_STATUS.REJECTED).length,
    nodesAwaitingApproval: nodes.filter((n) => n.status === NODE_STATUS.AWAITING_APPROVAL).length,
    nodesBlocked: nodes.filter((n) => n.status === NODE_STATUS.BLOCKED).length,
    nodesSkipped: nodes.filter((n) => n.status === NODE_STATUS.SKIPPED).length,
    nodesConditionalSkipped: nodes.filter((n) => n.status === NODE_STATUS.SKIPPED && Boolean(n.skippedByCondition)).length,
    fanOutShards: nodes.reduce(
      (sum, n) => sum + (n.fanOutExpanded && Array.isArray(n.fanOutChildren) ? n.fanOutChildren.length : 0),
      0,
    ),
    budgetTokens: Number(budgetState?.tokensUsed ?? budgetState?.totalTokens ?? 0),
    budgetCostUsd: Number(budgetState?.costUsd ?? budgetState?.totalCostUsd ?? 0),
    budgetDurationMs: Number(budgetState?.durationMs ?? budgetState?.totalDurationMs ?? 0),
    budgetDegraded: Boolean(budgetState?.degraded),
    budgetExceeded: Boolean(budgetState?.exceeded),
    writeScopeConflicts: writeScopeConflictsList.length,
    tiaSkipped: nodes.filter((n) => Boolean(n.outputs?.tiaDecision?.skippedByTia)).length,
    tiaIncremental: nodes.filter((n) => n.outputs?.tiaDecision?.mode === 'incremental').length,
    ticketsTotal: tickets.length,
    ticketsTruncated: tickets.filter((tkt) => Boolean(tkt.distilledContext?.budgetMetrics?.truncated)).length,
    ticketsRejected: tickets.filter((tkt) => tkt.status === 'REJECTED').length,
    selfHealAttempts: Math.max(healingRecords.length, Number(snap.selfHealing?.totalAttempts || 0)),
    selfHealRecovered: nodes.filter((n) => Boolean(n.healed)).length,
    worktreeMerges: merges.length,
    worktreeAutoMerged: merges.filter((m) => m.outcome === MERGE_OUTCOME.THREE_WAY_MERGED).length,
    worktreeSemanticResolved: merges.filter((m) => m.outcome === MERGE_OUTCOME.RESOLVED_SEMANTIC).length,
    worktreeConflicts: merges.filter((m) => m.outcome === MERGE_OUTCOME.CONFLICT).length,
  };

  const findings = [];
  const runStatus = String(snap.status || RUN_STATUS.PENDING).toUpperCase();

  if (runStatus !== RUN_STATUS.COMPLETED) {
    findings.push({
      severity: 'error',
      code: 'DAG_RUN_NOT_COMPLETED',
      message: `DAG run '${effectiveRunId}' ended with status '${runStatus}'`,
    });
  }

  for (const n of nodes) {
    if (n.status === NODE_STATUS.FAILED || n.status === NODE_STATUS.BLOCKED) {
      findings.push({
        severity: 'error',
        code: n.status === NODE_STATUS.BLOCKED ? 'DAG_NODE_BLOCKED' : 'DAG_NODE_FAILED',
        nodeId: n.id,
        message: `Node '${n.id}' (${n.role}) ${n.status}: ${n.blockReason || n.error || 'execution failure'}`,
      });
    } else if (n.status === NODE_STATUS.REJECTED) {
      findings.push({
        severity: 'error',
        code: 'DAG_NODE_REJECTED',
        nodeId: n.id,
        message: `Node '${n.id}' (${n.role}) REJECTED: ${n.error || 'Rejected by human approval'}`,
      });
    } else if (n.status === NODE_STATUS.AWAITING_APPROVAL) {
      findings.push({
        severity: 'error',
        code: 'DAG_AWAITING_APPROVAL',
        nodeId: n.id,
        message: `Node '${n.id}' (${n.role}) is awaiting human approval`,
      });
    }
  }

  for (const m of worktreeLedger.merges || []) {
    if (m.outcome === MERGE_OUTCOME.CONFLICT) {
      for (const c of m.conflicts || []) {
        findings.push({
          severity: 'error',
          code: 'WORKTREE_MERGE_CONFLICT',
          nodeId: m.nodeId,
          file: c.file,
          message: `Merge conflict in '${c.file}' between '${c.previousOwner || 'main'}' and '${m.nodeId}'`,
        });
      }
    }
  }

  if (metrics.ticketsTruncated > 0) {
    findings.push({
      severity: strict ? 'error' : 'warning',
      code: 'TICKET_CONTEXT_TRUNCATED',
      message: `${metrics.ticketsTruncated} agent ticket(s) exceeded token budget and were truncated`,
    });
  }

  if (metrics.budgetExceeded) {
    const reasons = Array.isArray(budgetState?.exceededReasons) && budgetState.exceededReasons.length > 0
      ? budgetState.exceededReasons.join('; ')
      : 'Run-level hard budget exceeded';
    findings.push({
      severity: 'error',
      code: 'DAG_BUDGET_EXCEEDED',
      message: `DAG run '${effectiveRunId}' stopped due to hard budget limit: ${reasons}`,
    });
  } else if (metrics.budgetDegraded) {
    findings.push({
      severity: 'warning',
      code: 'DAG_BUDGET_DEGRADED',
      message: `DAG run '${effectiveRunId}' triggered soft budget tier degradation (${metrics.budgetTokens} tokens, $${metrics.budgetCostUsd.toFixed(4)})`,
    });
  }

  if (metrics.writeScopeConflicts > 0) {
    findings.push({
      severity: 'warning',
      code: 'DAG_WRITE_SCOPE_CONFLICT',
      message: `${metrics.writeScopeConflicts} write-scope conflict pair(s) detected and serialized during scheduling`,
    });
  }

  const hasError = findings.some((f) => f.severity === 'error');
  const hasWarning = findings.some((f) => f.severity === 'warning');
  const ok = !hasError;
  const verdict = !ok ? 'FAIL' : (hasWarning ? 'WARN' : 'PASS');

  return {
    ok,
    hasRuns: true,
    strict: Boolean(strict),
    verdict,
    exitCode: ok ? 0 : 1,
    runId: effectiveRunId,
    pipeline: snap.pipeline || snap.pipelineDefinition?.name || effectiveRunId,
    status: runStatus,
    updatedAt: snap.updatedAt || null,
    metrics,
    findings,
    facts: extractWorkflowFactsFromDagRun(snap),
  };
}

/**
 * 将 DAG CI 门禁裁决报告格式化为 GitHub / GitLab Step Summary Markdown
 */
export function formatDagCiMarkdown(report, { lang = 'zh-CN' } = {}) {
  const isEn = lang === 'en';
  const lines = [];

  if (!report.hasRuns) {
    if (report.strict) {
      lines.push('> [!CAUTION]');
      lines.push(isEn
        ? '> **DAG Pipeline Gate Failed (Strict Mode)**: No DAG pipeline run records were found.'
        : '> **严苛模式 DAG 流水线门禁失败**：未检测到任何 DAG 运行记录。');
    } else {
      lines.push('> [!NOTE]');
      lines.push(isEn
        ? '> **DAG Pipeline Gate Skipped**: No DAG pipeline runs recorded in `.agents/cache/dag-runs/`.'
        : '> **DAG 流水线门禁已跳过**：当前项目尚无 `.agents/cache/dag-runs/` 运行记录。');
    }
    return lines.join('\n');
  }

  const icon = report.verdict === 'PASS' ? '🟢' : (report.verdict === 'WARN' ? '🟡' : '🔴');
  lines.push(isEn
    ? `## ${icon} Multi-Agent DAG Pipeline Gate: **${report.verdict}**`
    : `## ${icon} 多智能体 DAG 流水线门禁报告：**${report.verdict}**`);
  lines.push('');

  if (report.ok) {
    lines.push('> [!NOTE]');
    lines.push(isEn
      ? `> Run \`${report.runId}\` (\`${report.pipeline}\`) completed cleanly.`
      : `> 运行 \`${report.runId}\`（\`${report.pipeline}\`）已通过全部 DAG 门禁校验。`);
  } else {
    lines.push('> [!CAUTION]');
    lines.push(isEn
      ? `> Run \`${report.runId}\` (\`${report.pipeline}\`) failed DAG gate checks (status: \`${report.status}\`).`
      : `> 运行 \`${report.runId}\`（\`${report.pipeline}\`）未通过 DAG 门禁校验（状态：\`${report.status}\`）。`);
  }

  const m = report.metrics;
  lines.push('');
  lines.push(isEn ? '| Dimension | Metrics |' : '| 维度 | 指标统计 |');
  lines.push('| :--- | :--- |');
  const approvalSuffix = (m.nodesAwaitingApproval || m.nodesRejected)
    ? (isEn
      ? ` · ${m.nodesAwaitingApproval || 0} awaiting · ${m.nodesRejected || 0} rejected`
      : ` · ${m.nodesAwaitingApproval || 0} 待审批 · ${m.nodesRejected || 0} 驳回`)
    : '';
  lines.push(isEn
    ? `| **Nodes** | ${m.nodesCompleted}/${m.nodesTotal} completed · ${m.nodesFailed} failed · ${m.nodesBlocked} blocked · ${m.nodesSkipped} skipped${approvalSuffix} |`
    : `| **节点执行** | ${m.nodesCompleted}/${m.nodesTotal} 完成 · ${m.nodesFailed} 失败 · ${m.nodesBlocked} 阻断 · ${m.nodesSkipped} 跳过${approvalSuffix} |`);
  lines.push(isEn
    ? `| **Agent Tickets** | ${m.ticketsTotal} total · ${m.ticketsTruncated} truncated · ${m.ticketsRejected} rejected |`
    : `| **智能工单** | 共 ${m.ticketsTotal} 份 · ${m.ticketsTruncated} 份触发预算截断 · ${m.ticketsRejected} 份被打回 |`);
  lines.push(isEn
    ? `| **Self-Healing** | ${m.selfHealAttempts} attempt(s) · ${m.selfHealRecovered} node(s) recovered |`
    : `| **自主自愈** | 尝试 ${m.selfHealAttempts} 次 · 成功恢复 ${m.selfHealRecovered} 个节点 |`);
  const semanticSuffix = m.worktreeSemanticResolved > 0
    ? (isEn ? ` · ${m.worktreeSemanticResolved} semantic-resolved` : ` · ${m.worktreeSemanticResolved} 次语义消解`)
    : '';
  lines.push(isEn
    ? `| **Worktree Merge** | ${m.worktreeMerges} merge(s) · ${m.worktreeAutoMerged} three-way auto-merged${semanticSuffix} · ${m.worktreeConflicts} conflict(s) |`
    : `| **Worktree 合并** | 共 ${m.worktreeMerges} 次合入 · ${m.worktreeAutoMerged} 次三方自动合并${semanticSuffix} · ${m.worktreeConflicts} 次冲突 |`);
  if (m.budgetTokens > 0 || m.budgetCostUsd > 0 || m.budgetDegraded || m.budgetExceeded) {
    const budgetFlag = m.budgetExceeded
      ? (isEn ? 'exceeded' : '已熔断')
      : (m.budgetDegraded ? (isEn ? 'degraded' : '已降级') : (isEn ? 'healthy' : '正常'));
    lines.push(isEn
      ? `| **Budget** | ${m.budgetTokens} tokens · $${Number(m.budgetCostUsd || 0).toFixed(4)} · ${Math.round(Number(m.budgetDurationMs || 0))}ms · ${budgetFlag} |`
      : `| **预算熔断** | ${m.budgetTokens} tokens · $${Number(m.budgetCostUsd || 0).toFixed(4)} · ${Math.round(Number(m.budgetDurationMs || 0))}ms · ${budgetFlag} |`);
  }
  if (m.tiaIncremental > 0 || m.tiaSkipped > 0 || m.fanOutShards > 0 || m.writeScopeConflicts > 0) {
    lines.push(isEn
      ? `| **Efficiency & Guards** | TIA ${m.tiaIncremental} incremental / ${m.tiaSkipped} skipped · ${m.fanOutShards} fan-out shard(s) · ${m.writeScopeConflicts} write-scope conflict(s) |`
      : `| **提效与护栏** | TIA 增量 ${m.tiaIncremental} / 跳过 ${m.tiaSkipped} · 动态扇出 ${m.fanOutShards} 分片 · 写集冲突 ${m.writeScopeConflicts} 对 |`);
  }

  if (report.findings.length > 0) {
    lines.push('');
    lines.push(isEn ? '### Findings' : '### 异常与告警明细');
    for (const f of report.findings) {
      const badge = f.severity === 'error' ? '❌' : '⚠️';
      lines.push(`- ${badge} \`${f.code}\`: ${f.message}`);
    }
    lines.push('');
    lines.push(isEn
      ? `> Inspect details: \`flow-kit workflow dag inspect ${report.runId}\` · \`flow-kit workflow heal inspect --run ${report.runId}\` · \`flow-kit workflow worktree inspect --run ${report.runId}\``
      : `> 排查命令：\`flow-kit workflow dag inspect ${report.runId}\` · \`flow-kit workflow heal inspect --run ${report.runId}\` · \`flow-kit workflow worktree inspect --run ${report.runId}\``);
  }

  return lines.join('\n');
}

/**
 * 供 src/ci/gate.mjs 调用的非侵入式摘要片段：仅当存在 DAG 运行记录时才输出附加段落
 */
export function buildDagCiSummarySection(target, { strict = false, lang = 'en', report = null } = {}) {
  const resolved = report || evaluateDagRunForCi(target, { strict });
  if (!resolved.hasRuns && !strict) return '';
  return `\n---\n\n${formatDagCiMarkdown(resolved, { lang })}`;
}
