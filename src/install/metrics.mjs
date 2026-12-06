import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { queryMcpAudit } from './mcp-gateway.mjs';
import { readKitVersion } from './version.mjs';
import { computeDeliveryMetrics } from './delivery-observe.mjs';

// 服务版本跟随包版本，避免发版后 OTel service.version 停留在旧值。
// 审查遗留批 2026-11-23：改用 src/install/version.mjs 单源，替换本地 IIFE 双读。
const KIT_VERSION = readKitVersion();

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function readJsonl(file) {
  const rows = [];
  for (const line of readText(file).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      // null / 非对象行（如字面量 null）不是台账记录：跳过，防下游 r.ts / r.exitCode 访问抛错。
      if (row == null || typeof row !== 'object') continue;
      rows.push(row);
    } catch {
      // ignore malformed line
    }
  }
  return rows;
}

function within(ts, since) {
  const t = Date.parse(ts);
  return Number.isFinite(t) && t >= since;
}

function pct(n, d) {
  if (!d) return null;
  return Math.round((n / d) * 1000) / 10;
}

function listFiles(dir, re) {
  try {
    return fs.readdirSync(dir).filter((n) => re.test(n)).sort();
  } catch {
    return [];
  }
}

function gitSubjects(root, since) {
  try {
    const git = spawnSync(
      'git',
      ['log', `--since=${new Date(since).toISOString()}`, '--pretty=%s'],
      { encoding: 'utf8', cwd: root },
    );
    if (git.status !== 0) return null;
    return git.stdout.split(/\r?\n/).filter(Boolean);
  } catch {
    return null;
  }
}

function reworkStats(subjects) {
  if (!subjects || !subjects.length) return { commits: 0, rework: 0, rate: null };
  const rework = subjects.filter((s) => /^(fix|revert)(\(|:|!)/i.test(s)).length;
  return { commits: subjects.length, rework, rate: pct(rework, subjects.length) };
}

function collectDagRuntimeMetrics(root, sinceMs) {
  const runsDir = path.join(root, '.agents', 'cache', 'dag-runs');
  const out = {
    totalRuns: 0,
    completedRuns: 0,
    failedRuns: 0,
    rejectedRuns: 0,
    awaitingApprovalNodes: 0,
    passRate: null,
    totalTokens: 0,
    totalCostUsd: 0,
    budgetExceededRuns: 0,
    tiaHits: 0,
    selfHealRecovered: 0,
  };
  for (const name of listFiles(runsDir, /\.json$/)) {
    let snap;
    try {
      snap = JSON.parse(readText(path.join(runsDir, name)));
    } catch {
      continue;
    }
    if (!snap || typeof snap !== 'object' || typeof snap.runId !== 'string') continue;
    const ts = snap.updatedAt || snap.startedAt;
    if (ts && !within(ts, sinceMs)) continue;

    out.totalRuns += 1;
    const status = String(snap.status || '').toUpperCase();
    if (status === 'COMPLETED') out.completedRuns += 1;
    else if (status === 'FAILED') out.failedRuns += 1;
    else if (status === 'REJECTED') out.rejectedRuns += 1;

    const budgetState = snap.budget?.state || null;
    out.totalTokens += Number(budgetState?.tokensUsed ?? budgetState?.totalTokens ?? 0);
    out.totalCostUsd += Number(budgetState?.costUsd ?? budgetState?.totalCostUsd ?? 0);
    if (budgetState?.exceeded) out.budgetExceededRuns += 1;

    for (const node of Object.values(snap.nodes || {})) {
      if (!node || typeof node !== 'object') continue;
      if (String(node.status || '').toUpperCase() === 'AWAITING_APPROVAL') out.awaitingApprovalNodes += 1;
      if (node.healed) out.selfHealRecovered += 1;
      const tiaMode = node.outputs?.tiaDecision?.mode;
      if (tiaMode === 'incremental' || node.outputs?.tiaDecision?.skippedByTia) out.tiaHits += 1;
    }
  }
  out.totalCostUsd = Math.round(out.totalCostUsd * 1e6) / 1e6;
  const terminalCount = out.completedRuns + out.failedRuns + out.rejectedRuns;
  out.passRate = terminalCount > 0 ? pct(out.completedRuns, terminalCount) : null;
  return out;
}

export function computeAiDoraMetrics(root, options = {}) {
  const days = options.days ? Number(options.days) : 30;
  const now = options.now || Date.now();
  const since = now - days * 86400000;
  const missing = [];

  // 1. 验证台账与自愈耗时 (Verifications & MTTR)
  const verFile = path.join(root, '.agents', 'verifications.jsonl');
  const verRows = readJsonl(verFile);
  if (!verRows.length) missing.push('.agents/verifications.jsonl');

  const verRecent = verRows.filter((r) => within(r.ts, since));
  const totalVerifications = verRecent.length;
  const passedVerifications = verRecent.filter((r) => Number(r.exitCode) === 0).length;
  const failedVerifications = totalVerifications - passedVerifications;
  const passRate = pct(passedVerifications, totalVerifications);

  // 计算自愈平均耗时 MTTR (秒)：从 failed 行到随后的首个 passed 行的时间跨度
  const sortedVers = [...verRecent].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const recoveryTimes = [];
  for (let i = 0; i < sortedVers.length; i += 1) {
    if (Number(sortedVers[i].exitCode) !== 0) {
      const failTime = Date.parse(sortedVers[i].ts);
      for (let j = i + 1; j < sortedVers.length; j += 1) {
        if (Number(sortedVers[j].exitCode) === 0) {
          const passTime = Date.parse(sortedVers[j].ts);
          const diffSec = (passTime - failTime) / 1000;
          if (diffSec >= 0 && diffSec <= 86400) {
            recoveryTimes.push(diffSec);
            i = j; // 跳至恢复点
          }
          break;
        }
      }
    }
  }
  const proxyMttrSeconds = recoveryTimes.length
    ? Math.round(recoveryTimes.reduce((a, b) => a + b, 0) / recoveryTimes.length)
    : null;

  // 2. 事故与逃逸缺陷 (Incidents)
  const incidentDir = path.join(root, 'workflow', 'incidents');
  const incidents = listFiles(incidentDir, /\.md$/).map((n) => readText(path.join(incidentDir, n)));
  if (!fs.existsSync(incidentDir)) missing.push('workflow/incidents/');
  const openIncidents = incidents.filter((t) => !/closed|done|已关闭/i.test(t)).length;

  // 3. 变更失败率 (Change Failure Rate - CFR)
  // 安全修复批 2026-11-23（fail-closed）：窗口内无可判数据时分母为 0，CFR 返回 null
  // 而不是冒充 0（0% 曾把空台账直接抬进 Elite 评级）
  const denominator = totalVerifications + openIncidents;
  const proxyCfr = denominator > 0
    ? Math.round(((failedVerifications + openIncidents) / denominator) * 1000) / 10
    : null;

  // 4. 交付与合流频次 (Deployment Frequency - DF)
  const subjects = gitSubjects(root, since);
  if (!subjects) missing.push('git log');
  const commits = subjects ? subjects.length : null;
  const proxyDeploymentsPerDay = subjects ? Math.round((commits / Math.max(1, days)) * 10) / 10 : null;
  const rework = subjects ? reworkStats(subjects) : null;

  // 有真实生产部署台账时，DORA 三项改用部署口径；否则保持既有代理口径。
  const delivery = computeDeliveryMetrics(root, { days, now });
  const hasJudgableData = denominator > 0 || delivery.hasProductionData;
  const cfr = delivery.hasProductionData ? delivery.changeFailureRate : proxyCfr;
  const mttrSeconds = delivery.mttrSeconds ?? proxyMttrSeconds;
  const deploymentsPerDay = delivery.hasProductionData ? delivery.deploymentsPerDay : proxyDeploymentsPerDay;

  // 5. 复核意见采纳率 (AI Acceptance Rate)
  const reviewDir = path.join(root, 'workflow', 'reviews.d');
  let adopted = 0;
  let rejected = 0;
  for (const name of listFiles(reviewDir, /\.md$/)) {
    const text = readText(path.join(reviewDir, name));
    for (const line of text.split(/\r?\n/)) {
      if (!/^\|/.test(line)) continue;
      if (/采纳/.test(line) && !/拒绝/.test(line)) adopted += 1;
      if (/拒绝/.test(line)) rejected += 1;
    }
  }
  if (!fs.existsSync(reviewDir)) missing.push('workflow/reviews.d/');
  const aiAcceptanceRate = pct(adopted, adopted + rejected);

  // 6. MCP 工具合规率 (Tool Compliance Rate)
  const auditRes = queryMcpAudit(root, { days });
  const toolComplianceRate = auditRes.summary.totalCalls > 0
    ? pct(auditRes.summary.allowedCalls, auditRes.summary.totalCalls)
    : null;

  // 7. 综合评级 (DORA Performance Tier)
  // 安全修复批 2026-11-23（fail-closed）：窗口内无任何可判数据时不评 Elite/High，
  // tier 标记 Insufficient（cfr 为 null 时不参与数值比较）；
  // 缺少 MTTR 或通过率观测值同样不通过 Elite
  let doraTier = 'Medium';
  if (!hasJudgableData) {
    doraTier = 'Insufficient';
  } else if (cfr <= 15 && passRate != null && passRate >= 80 && mttrSeconds != null && mttrSeconds <= 3600) {
    doraTier = 'Elite';
  } else if (cfr <= 30 && (passRate == null || passRate >= 65)) {
    doraTier = 'High';
  } else if (cfr > 50 || (passRate != null && passRate < 40)) {
    doraTier = 'Low';
  }

  const dagRuntime = collectDagRuntimeMetrics(root, since);

  return {
    windowDays: days,
    since: new Date(since).toISOString(),
    doraTier,
    dora: {
      changeFailureRate: cfr,
      mttrSeconds,
      deploymentsPerDay,
      leadTimeHours: null,
    },
    delivery,
    aiEngineering: {
      totalVerifications,
      passedVerifications,
      failedVerifications,
      passRate,
      aiAcceptanceRate,
      toolComplianceRate,
      reworkRate: rework ? rework.rate : null,
      totalCommits: commits,
      openIncidents,
      mcpAuditSummary: auditRes.summary,
    },
    dagRuntime,
    missingSources: missing,
  };
}

export function exportOpenTelemetryMetrics(metrics, serviceVersion = KIT_VERSION) {
  const nowNano = `${Date.now()}000000`;
  const m = metrics;

  const dataPoints = [];

  const addGauge = (name, desc, unit, val) => {
    if (val != null && Number.isFinite(Number(val))) {
      dataPoints.push({
        name,
        description: desc,
        unit,
        gauge: {
          dataPoints: [
            {
              asDouble: Number(val),
              timeUnixNano: nowNano,
            },
          ],
        },
      });
    }
  };

  addGauge('ai_dora.change_failure_rate', 'Change failure rate percentage', '%', m.dora.changeFailureRate);
  addGauge('ai_dora.mttr_seconds', 'Mean time to recover in seconds', 's', m.dora.mttrSeconds);
  addGauge('ai_dora.deployments_per_day', 'Deployments and commits per day', '1/d', m.dora.deploymentsPerDay);
  if (m.delivery) {
    addGauge('ai_dora.production_deployments_total', 'Production deployment attempts in window', '1', m.delivery.totalProductionDeployments);
    addGauge('ai_dora.production_deployments_succeeded', 'Successful production deployments in window', '1', m.delivery.successfulProductionDeployments);
    addGauge('ai_dora.production_deployments_failed', 'Failed production deployments in window', '1', m.delivery.failedProductionDeployments);
    addGauge('ai_dora.delivery_observations_total', 'Delivery observations in window', '1', m.delivery.observationCount);
  }
  addGauge('ai_dora.verification_pass_rate', 'Verification pass rate percentage', '%', m.aiEngineering.passRate);
  addGauge('ai_dora.ai_acceptance_rate', 'AI review and human touch acceptance rate', '%', m.aiEngineering.aiAcceptanceRate);
  addGauge('ai_dora.tool_compliance_rate', 'MCP tool security compliance rate', '%', m.aiEngineering.toolComplianceRate);
  addGauge('ai_dora.rework_rate', 'Rework commit rate percentage', '%', m.aiEngineering.reworkRate);
  if (m.dagRuntime && m.dagRuntime.totalRuns > 0) {
    addGauge('ai_dora.dag_runs_total', 'Total DAG pipeline runs in window', '1', m.dagRuntime.totalRuns);
    addGauge('ai_dora.dag_pass_rate', 'DAG pipeline terminal pass rate', '%', m.dagRuntime.passRate);
    addGauge('ai_dora.dag_tokens_total', 'Total tokens consumed by DAG runs', 'tokens', m.dagRuntime.totalTokens);
    addGauge('ai_dora.dag_cost_usd', 'Total USD cost consumed by DAG runs', 'USD', m.dagRuntime.totalCostUsd);
    addGauge('ai_dora.dag_budget_exceeded_runs', 'DAG runs stopped by hard budget limit', '1', m.dagRuntime.budgetExceededRuns);
    addGauge('ai_dora.dag_tia_hits', 'DAG test nodes accelerated or skipped by TIA', '1', m.dagRuntime.tiaHits);
    addGauge('ai_dora.dag_self_heal_recovered', 'DAG nodes recovered via self-healing', '1', m.dagRuntime.selfHealRecovered);
  }

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: 'agentic-flow-kit' } },
            { key: 'service.version', value: { stringValue: serviceVersion } },
            { key: 'dora.tier', value: { stringValue: m.doraTier } },
            { key: 'dora.window_days', value: { intValue: m.windowDays } },
          ],
        },
        scopeMetrics: [
          {
            scope: {
              name: 'flow-kit.ai-dora',
              version: '1.0.0',
            },
            metrics: dataPoints,
          },
        ],
      },
    ],
  };
}

export function renderMetricsMarkdown(m) {
  const fmtPct = (v) => (v == null ? 'Insufficient' : `${v}%`);
  const fmtSec = (v) => (v == null ? 'Insufficient' : `${v}s`);
  const deploymentSource = m.delivery?.source === 'deployment-ledger';
  const cfrDefinition = deploymentSource ? '生产部署失败记录与失败观察占比' : '验证中断与未关闭缺陷占比';
  const mttrDefinition = deploymentSource ? '部署失败观察到恢复健康或回滚耗时' : '失败红灯到重新验证绿灯耗时';
  const dfDefinition = deploymentSource ? '生产部署台账日均部署次数' : '日均成功交付与合流提交';

  const lines = [
    `# AI-DORA 研发效能度量大盘（过去 ${m.windowDays} 天）`,
    '',
    `> **综合效能评级**：**${m.doraTier}** | 评估窗口自：${m.since.slice(0, 10)}`,
    '',
    '## 1. 核心 DORA 工程四指标',
    '',
    '| DORA 维度 | 指标定义 | 当前值 | 评级基准 |',
    '|---|---|---|---|',
    `| 变更失败率 (CFR) | ${cfrDefinition} | **${fmtPct(m.dora.changeFailureRate)}** | Elite ≤ 15% / High ≤ 30% |`,
    `| 自愈平均耗时 (MTTR) | ${mttrDefinition} | **${fmtSec(m.dora.mttrSeconds)}** | Elite ≤ 3600s / High ≤ 14400s |`,
    `| 交付/合流频次 (DF) | ${dfDefinition} | **${m.dora.deploymentsPerDay == null ? 'Insufficient' : `${m.dora.deploymentsPerDay} 次/日`}** | 按日持续交付 |`,
    '| 前置准备时间 (Lead Time) | 意图提出到验收归档平均周期 | Insufficient | 视任务复杂度 |',
    '',
    '## 2. AI 原生人机协同与质量深度指标',
    '',
    '| 指标项 | 统计口径 | 当前表现 |',
    '|---|---|---|',
    `| 验证首次通过率 | 机器流水线门禁一次全通率 | ${fmtPct(m.aiEngineering.passRate)} (${m.aiEngineering.passedVerifications}/${m.aiEngineering.totalVerifications}) |`,
    `| AI 建议采纳率 | 人件门/复核意见采纳比率 | ${fmtPct(m.aiEngineering.aiAcceptanceRate)} |`,
    `| MCP 工具安全合规率 | 网关放行 vs 越权/危险调用拦截 | ${fmtPct(m.aiEngineering.toolComplianceRate)} |`,
    `| 返工提交占比 | fix/revert 修复型提交占比 | ${fmtPct(m.aiEngineering.reworkRate)} |`,
    `| 活跃未关闭缺陷 | incidents/ 待关闭工单 | ${m.aiEngineering.openIncidents} 个 |`,
    '',
  ];

  if (m.dagRuntime && m.dagRuntime.totalRuns > 0) {
    const dr = m.dagRuntime;
    lines.push(
      '## 3. 多智能体 DAG 运行效能',
      '',
      '| DAG 维度 | 统计值 |',
      '|---|---|',
      `| 流水线运行 / 通过率 | ${dr.totalRuns} 次运行（通过 ${dr.completedRuns} / 失败 ${dr.failedRuns} / 驳回 ${dr.rejectedRuns}） · 通过率 ${fmtPct(dr.passRate)} |`,
      `| 待人工审批节点 | ${dr.awaitingApprovalNodes} 个 |`,
      `| Token / 费用消耗 | ${dr.totalTokens} tokens · $${Number(dr.totalCostUsd || 0).toFixed(4)}（硬预算熔断 ${dr.budgetExceededRuns} 次） |`,
      `| TIA 增量选测命中 / 自愈恢复 | TIA ${dr.tiaHits} 次 · 自愈恢复 ${dr.selfHealRecovered} 节点 |`,
      '',
    );
  }

  if (m.missingSources.length) {
    lines.push('## 数据源缺口提示', '');
    for (const src of m.missingSources) {
      lines.push(`- 缺 \`${src}\`：该项指标回退或近似计算。`);
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

export function checkMetricsThresholds(metrics, thresholds = {}) {
  const violations = [];

  // 安全修复批 2026-11-23（fail-closed）：阈值已声明而对应指标为 null/缺失时计 violation，
  // 不再静默跳过（null > x 恒 false 曾让空台账直接判过）
  // 2026-12-05：阈值本身非数值（如 'abc' → Number 后 NaN）同样计 violation，不得静默禁用该阈值。
  if (thresholds.maxCfr != null) {
    if (!Number.isFinite(Number(thresholds.maxCfr))) {
      violations.push(`CFR threshold is not a number (got: ${thresholds.maxCfr})`);
    } else if (metrics.dora.changeFailureRate == null) {
      violations.push(`CFR data missing (threshold declared: max ${thresholds.maxCfr}%)`);
    } else if (metrics.dora.changeFailureRate > Number(thresholds.maxCfr)) {
      violations.push(`CFR (${metrics.dora.changeFailureRate}%) exceeds threshold (${thresholds.maxCfr}%)`);
    }
  }

  if (thresholds.maxMttr != null) {
    if (!Number.isFinite(Number(thresholds.maxMttr))) {
      violations.push(`MTTR threshold is not a number (got: ${thresholds.maxMttr})`);
    } else if (metrics.dora.mttrSeconds == null) {
      violations.push(`MTTR data missing (threshold declared: max ${thresholds.maxMttr}s)`);
    } else if (metrics.dora.mttrSeconds > Number(thresholds.maxMttr)) {
      violations.push(`MTTR (${metrics.dora.mttrSeconds}s) exceeds threshold (${thresholds.maxMttr}s)`);
    }
  }

  if (thresholds.minPassRate != null) {
    if (!Number.isFinite(Number(thresholds.minPassRate))) {
      violations.push(`Pass Rate threshold is not a number (got: ${thresholds.minPassRate})`);
    } else if (metrics.aiEngineering.passRate == null) {
      violations.push(`Pass Rate data missing (threshold declared: min ${thresholds.minPassRate}%)`);
    } else if (metrics.aiEngineering.passRate < Number(thresholds.minPassRate)) {
      violations.push(`Pass Rate (${metrics.aiEngineering.passRate}%) below required minimum (${thresholds.minPassRate}%)`);
    }
  }

  if (thresholds.maxRework != null) {
    if (!Number.isFinite(Number(thresholds.maxRework))) {
      violations.push(`Rework rate threshold is not a number (got: ${thresholds.maxRework})`);
    } else if (metrics.aiEngineering.reworkRate == null) {
      violations.push(`Rework rate data missing (threshold declared: max ${thresholds.maxRework}%)`);
    } else if (metrics.aiEngineering.reworkRate > Number(thresholds.maxRework)) {
      violations.push(`Rework rate (${metrics.aiEngineering.reworkRate}%) exceeds threshold (${thresholds.maxRework}%)`);
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}
