#!/usr/bin/env node
// outcome-metrics.mjs — 交付结果指标（而不是机制成本）
//
// 背景（Anthropic《The AI-native SDLC playbook》）：每个 play 都应回答
// “是否真的变好”，指标分 leading / lagging。既有 mechanism-registry 记的是
// 门禁触发量与退役阈值（成本面），本脚本补结果面：
//
//   - 首次过门率 / 验证通过率（verifications.jsonl）
//   - 逃逸缺陷与复盘量（workflow/incidents）
//   - 复核意见采纳率（workflow/reviews.d）——事件级近似
//   - 行为评测通过率与陈旧面（.agents/evals/results.jsonl）
//   - 返工提交占比（git log，可选）
//   - 派发报告预算超限月（workflow/delegations.d 分片正文字数，advisory）——计量单源
//   - Guard MCP 审计：放行/拒绝/失败关闭计数（.agents/mcp-audit.jsonl，server=flow-kit-guard）
//     = agg-delegations.reportBudgetStats（口径：月合计 vs 报告数×单报告预算，分片去空白字符，不造数）
//   - 记忆注入命中率 / 采纳率（R10-3）：活跃注入记忆 vs 查询命中（memory-hits.jsonl）与
//     确认台账引用（confirm-doc --memory）；全量口径，缺源时显式 insufficient，不把 0 当结论
//
// 输出：workflow/metrics/outcome.md；--json 输出机器可读。
// 诚实边界：只聚合已有台账；缺源在报告末尾单列，不造数、不把 0 当“很好”。
//
// 用法：
//   flow-kit run outcome-metrics.mjs [--days 30] [--json] [--out <path>]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { reportBudgetStats } from './agg-delegations.mjs';
import { readStore as readMemoryStore } from './memory-lifecycle.mjs';

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function readJsonl(file) {
  const rows = [];
  for (const line of readText(file).split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* ignore */
    }
  }
  return rows;
}

export function within(ts, since) {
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

export function frontmatterStatus(text) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return '';
  const s = m[1].match(/^\s*状态:\s*(\S+)/m);
  return s ? s[1] : '';
}

// gitSubjects(root, since)：时间窗内提交主题列表（outcome-metrics 与 owner-digest 的同一 git 访问方式，
// 禁第三份实现；非 git / 命令失败返回 null——调用方显式报「无 git」，不静默当 0）。
export function gitSubjects(root, since) {
  const git = spawnSync('git', ['log', `--since=${new Date(since).toISOString()}`, '--pretty=%s'], { encoding: 'utf8', cwd: root });
  if (git.status !== 0) return null;
  return git.stdout.split(/\r?\n/).filter(Boolean);
}

// reworkStats(subjects)：返工提交占比口径单源（fix/revert 前缀；collect 与 owner-digest 共用，禁复制第三份正则）。
export function reworkStats(subjects) {
  const rework = subjects.filter((s) => /^(fix|revert)(\(|:|!)/i.test(s)).length;
  return { commits: subjects.length, rework, rate: pct(rework, subjects.length) };
}

// incidentOpen(text)：事故未关闭口径单源（frontmatter 状态不属 closed/done/已关闭；collect 与 owner-digest 共用）。
export function incidentOpen(text) {
  return !/closed|done|已关闭/i.test(frontmatterStatus(text));
}

export function collect(root, { days = 30, now = Date.now()} = {}) {
  const since = now - days * 86400000;
  const missing = [];
  const out = { days, since: new Date(since).toISOString() };

  // 1) 验证通过率
  const verifications = readJsonl(path.join(root, '.agents', 'verifications.jsonl'));
  if (!verifications.length) missing.push('.agents/verifications.jsonl');
  const verRecent = verifications.filter((r) => within(r.ts, since));
  out.verification = {
    total: verifications.length,
    recent: verRecent.length,
    pass: verRecent.filter((r) => Number(r.exitCode) === 0).length,
    passRate: pct(verRecent.filter((r) => Number(r.exitCode) === 0).length, verRecent.length),
    gateAvg: (() => {
      const gs = verRecent.filter((r) => Number.isFinite(Number(r.gates))).map((r) => Number(r.gates));
      return gs.length ? Math.round((gs.reduce((a, b) => a + b, 0) / gs.length) * 10) / 10 : null;
    })(),
  };

  // 2) 事故 / 逃逸缺陷
  const incidentDir = path.join(root, 'workflow', 'incidents');
  const incidents = listFiles(incidentDir, /\.md$/)
    .filter((name) => name !== '_TEMPLATE.md')
    .map((n) => readText(path.join(incidentDir, n)));
  if (!fs.existsSync(incidentDir)) missing.push('workflow/incidents/');
  const open = incidents.filter((t) => incidentOpen(t)).length;
  out.incidents = { total: incidents.length, open, closed: incidents.length - open };

  // 3) 复核意见采纳率（事件级近似：数 reviews.d 表格里的采纳/拒绝/误报单元格）
  const reviewDir = path.join(root, 'workflow', 'reviews.d');
  let adopted = 0; let rejected = 0; let misreport = 0;
  for (const name of listFiles(reviewDir, /\.md$/)) {
    if (name === '_TEMPLATE.md') continue;
    const text = readText(path.join(reviewDir, name));
    for (const line of text.split(/\r?\n/)) {
      if (!/^\|/.test(line)) continue;
      if (/采纳/.test(line) && !/拒绝/.test(line)) adopted += 1;
      if (/拒绝/.test(line)) rejected += 1;
      if (/误报/.test(line)) misreport += 1;
    }
  }
  if (!fs.existsSync(reviewDir)) missing.push('workflow/reviews.d/');
  out.review = { adopted, rejected, misreport, adoptionRate: pct(adopted, adopted + rejected) };

  // 4) 行为评测
  const evalRows = readJsonl(path.join(root, '.agents', 'evals', 'results.jsonl'));
  if (!evalRows.length) missing.push('.agents/evals/results.jsonl');
  const bySig = new Map();
  for (const r of evalRows) {
    if (!r || !r.signature) continue;
    const prev = bySig.get(r.signature);
    if (!prev || Date.parse(r.ts) > Date.parse(prev.ts)) bySig.set(r.signature, r);
  }
  const latest = [...bySig.values()];
  const fresh = latest.filter((r) => within(r.ts, since));
  const latestRecord = latest.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))[0] || null;
  out.evals = {
    signatures: latest.length,
    fresh: fresh.length,
    lastPassRate: latestRecord?.passRate ?? null,
    stale: latest.length - fresh.length,
    runs: latestRecord?.runs ?? null,
    variance: latestRecord?.variance ?? null,
    costUsd: latestRecord?.costUsd ?? null,
    latencyMs: latestRecord?.latencyMs ?? null,
    holdoutPassRate: latestRecord?.holdoutPassRate ?? null,
  };

  // 4.5) Guard MCP 审计：拒绝数与失败关闭是“强制力是否在生效”的直接信号。
  const auditRows = readJsonl(path.join(root, '.agents', 'mcp-audit.jsonl'));
  if (!auditRows.length) missing.push('.agents/mcp-audit.jsonl');
  const guardRows = auditRows.filter((r) => r && r.server === 'flow-kit-guard' && within(r.timestamp, since));
  const guardByTool = {};
  let guardFailClosed = 0;
  for (const row of guardRows) {
    const tool = typeof row.tool === 'string' && row.tool ? row.tool : 'unknown';
    guardByTool[tool] = (guardByTool[tool] || 0) + 1;
    if (/hook missing|hook exit|not parseable|fail-closed/i.test(String(row.reason || ''))) guardFailClosed += 1;
  }
  out.mcp = {
    total: guardRows.length,
    allowed: guardRows.filter((r) => r.decision === 'ALLOWED').length,
    denied: guardRows.filter((r) => r.decision !== 'ALLOWED').length,
    failClosed: guardFailClosed,
    byTool: guardByTool,
  };

  // 4.6) Runtime（L2 宏循环）：状态在 .agents/cache/runtime/<runId>.json，
  //      用量在 .agents/usage.jsonl（ref=runtime）。状态看结果，台账看成本；两边都缺才入 missing。
  const runtimeDir = path.join(root, '.agents', 'cache', 'runtime');
  const runtimeStates = listFiles(runtimeDir, /\.json$/).map((name) => {
    try {
      return JSON.parse(readText(path.join(runtimeDir, name)));
    } catch {
      return null;
    }
  }).filter(Boolean);
  const runtimeRecent = runtimeStates.filter((s) => within(s.startedAt, since));
  const usageRows = readJsonl(path.join(root, '.agents', 'usage.jsonl'));
  const runtimeUsageRows = usageRows.filter((r) => r && r.ref === 'runtime' && within(r.ts, since));
  const runtimeStatus = { done: 0, stopped: 0, blocked: 0, running: 0 };
  for (const s of runtimeRecent) runtimeStatus[s.status] = (runtimeStatus[s.status] || 0) + 1;
  const runtimeModes = { selected: 0, full: 0, 'fallback-full': 0, none: 0 };
  for (const s of runtimeRecent) {
    const mode = s.lastVerification?.mode || 'none';
    runtimeModes[mode in runtimeModes ? mode : 'none'] += 1;
  }
  out.runtime = {
    runs: runtimeRecent.length,
    done: runtimeStatus.done,
    stopped: runtimeStatus.stopped,
    blocked: runtimeStatus.blocked,
    running: runtimeStatus.running,
    passRate: pct(runtimeStatus.done, runtimeStatus.done + runtimeStatus.stopped + runtimeStatus.blocked),
    steps: runtimeRecent.reduce((a, s) => a + (Array.isArray(s.steps) ? s.steps.length : 0), 0),
    verification: runtimeModes,
    usage: {
      rows: runtimeUsageRows.length,
      tokens: runtimeUsageRows.reduce((a, r) => a + (Number(r.inputTokens) || 0) + (Number(r.outputTokens) || 0), 0),
      costUsd: runtimeUsageRows.reduce((a, r) => a + (Number(r.costUsd) || 0), 0),
    },
  };
  if (!runtimeStates.length && !usageRows.length) missing.push('.agents/cache/runtime/');

  // 4.7) 记忆注入效果（R10-3）：全量口径，不受 --days 限制——注入层是当前状态，命中/引用是累计事实。
  //     注入命中率 = 被查询命中过的活跃注入记忆 / 活跃注入记忆；
  //     采纳率 = 在 approved/done/fixed/closed 确认行被引用的活跃注入记忆 / 活跃注入记忆。
  const memFile = path.join(root, '.agents', 'memory', 'records.jsonl');
  const memRows = (() => {
    try {
      return readMemoryStore(root).records;
    } catch {
      return [];
    }
  })();
  if (!fs.existsSync(memFile)) missing.push('.agents/memory/records.jsonl');
  const injectedIds = new Set(memRows.filter((r) => r && r.state === 'active').map((r) => r.id));
  const hitIds = new Set();
  for (const row of readJsonl(path.join(root, '.agents', 'cache', 'memory-hits.jsonl'))) {
    for (const hit of Array.isArray(row?.results) ? row.results : []) {
      if (hit && injectedIds.has(hit.id)) hitIds.add(hit.id);
    }
  }
  const ledgerRows = readJsonl(path.join(root, '.agents', 'confirmations.jsonl'));
  const shardDir = path.join(root, '.agents', 'confirmations.d');
  for (const name of listFiles(shardDir, /\.jsonl$/)) ledgerRows.push(...readJsonl(path.join(shardDir, name)));
  const citedIds = new Set();
  const adoptedIds = new Set();
  const ADOPTING = new Set(['approved', 'done', 'fixed', 'closed']);
  for (const row of ledgerRows) {
    if (!row || !Array.isArray(row.memory)) continue;
    for (const id of row.memory) {
      if (!injectedIds.has(id)) continue;
      citedIds.add(id);
      if (ADOPTING.has(row.stage)) adoptedIds.add(id);
    }
  }
  const insufficient = [];
  if (!injectedIds.size) insufficient.push('no-injected-memory');
  if (!hitIds.size) insufficient.push('no-memory-hits');
  if (!citedIds.size) insufficient.push('no-memory-citations');
  out.memory = {
    injectedActive: injectedIds.size,
    hitIds: hitIds.size,
    injectionHitRate: pct(hitIds.size, injectedIds.size),
    citedIds: citedIds.size,
    adoptedIds: adoptedIds.size,
    adoptionRate: pct(adoptedIds.size, injectedIds.size),
    insufficient,
  };

  // 5) 返工提交占比（可选：无 git 时省略——gitSubjects/reworkStats 单源，owner-digest 同源引用）
  const subjects = gitSubjects(root, since);
  if (subjects) out.rework = reworkStats(subjects);

  // 6) 派发报告预算（dispatch-budget，advisory）：超限月进入聚合面。只加字段不加门禁；缺源入 missing。
  //    overCount/overMonths 口径（2026-11-16 修正）：按月·报告数加权——月合计 > 该月报告数×单报告预算
  //    才计超限月（旧口径月合计直比单报告预算，多报告月结构性误报）。字段形状不变，仅语义修正。
  const rb = reportBudgetStats(root);
  out.reportBudget = {
    budget: rb.budget,
    shards: rb.byMonth.length,
    overCount: rb.overCount,
    overMonths: rb.byMonth.filter((x) => x.over === true).map((x) => `${x.ym}:${x.chars}`),
  };
  if (!rb.hasShards) missing.push('workflow/delegations.d/');
  if (rb.configMissing) missing.push('.agents/config/dispatch.json');

  out.missing = missing;
  return out;
}

export function renderMarkdown(m) {
  const fmt = (v) => (v == null ? '—' : `${v}%`);
  const toolSummary = Object.entries(m.mcp?.byTool || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([tool]) => tool)
    .join(', ') || '—';
  const lines = [
    `# 交付结果指标（近 ${m.days} 天）`,
    '',
    `> 生成时间 ${new Date().toISOString()}；来源为本地台账，缺源单列，不把 0 当“很好”。`,
    '',
    '| 面 | Leading / Lagging | 值 |',
    '|---|---|---|',
    `| 验证通过率 | Leading | ${fmt(m.verification.passRate)}（${m.verification.pass}/${m.verification.recent} 次，均门数 ${m.verification.gateAvg ?? '—'}） |`,
    `| 行为评测陈旧面 | Leading | ${m.evals.stale}/${m.evals.signatures} 个签名过期；最新通过率 ${fmt(m.evals.lastPassRate)} |`,
    `| 行为评测成本 | Leading | runs ${m.evals.runs ?? '—'}；cost ${m.evals.costUsd == null ? '—' : `${m.evals.costUsd} USD`}；latency ${m.evals.latencyMs == null ? '—' : `${m.evals.latencyMs} ms`}；holdout ${m.evals.holdoutPassRate == null ? '—' : `${Math.round(m.evals.holdoutPassRate * 1000) / 10}%`} |`,
    `| Guard MCP 拒绝 | Leading | ${m.mcp.denied}/${m.mcp.total} 次拒绝；fail-closed ${m.mcp.failClosed}；工具 ${toolSummary} |`,
    `| Runtime 完成率 | Leading | ${fmt(m.runtime?.passRate)}（done ${m.runtime?.done ?? 0}/${m.runtime?.runs ?? 0} runs，steps ${m.runtime?.steps ?? 0}；verification selected ${m.runtime?.verification?.selected ?? 0} / fallback-full ${m.runtime?.verification?.['fallback-full'] ?? 0}；tokens ${m.runtime?.usage?.tokens ?? 0}；cost ${m.runtime?.usage?.costUsd ?? 0} USD） |`,
    `| 复核采纳率 | Leading | ${fmt(m.review.adoptionRate)}（采纳 ${m.review.adopted} / 拒绝 ${m.review.rejected} / 误报 ${m.review.misreport}） |`,
    `| 记忆注入命中率 | Leading | ${fmt(m.memory.injectionHitRate)}（命中 ${m.memory.hitIds}/${m.memory.injectedActive} 条活跃注入记忆${m.memory.insufficient.length ? `；insufficient-data：${m.memory.insufficient.join(', ')}` : ''}） |`,
    `| 记忆采纳率 | Leading | ${fmt(m.memory.adoptionRate)}（审批/关单行引用 ${m.memory.adoptedIds}/${m.memory.injectedActive}；任意确认行引用 ${m.memory.citedIds}） |`,
    `| 返工提交占比 | Lagging | ${m.rework ? `${fmt(m.rework.rate)}（${m.rework.rework}/${m.rework.commits}）` : '—（无 git）'} |`,
    `| 派发报告预算超限 | Leading | ${m.reportBudget && m.reportBudget.budget != null ? `预算 ${m.reportBudget.budget} 字符（advisory）；delegations.d 分片正文超限 ${m.reportBudget.overCount}/${m.reportBudget.shards} 月${m.reportBudget.overMonths.length ? `（${m.reportBudget.overMonths.join('、')}）` : ''}（口径：月合计 vs 报告数×单报告预算，分片去空白字符）` : '—'} |`,
    `| 未关闭事故 | Lagging | ${m.incidents.open}/${m.incidents.total} |`,
    '',
  ];
  if (m.missing.length) {
    lines.push('## 数据缺口', '');
    for (const x of m.missing) lines.push(`- 缺 \`${x}\`：该行指标为空/近似，不据此下结论。`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

function argOf(argv, name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  return v == null || v.startsWith('--') ? true : v;
}

function main() {
  const argv = process.argv.slice(2);
  const root = path.resolve(argOf(argv, 'root', process.cwd()));
  const days = Number(argOf(argv, 'days', 30)) || 30;
  const m = collect(root, { days });
  if (argv.includes('--json')) {
    console.log(JSON.stringify(m, null, 2));
    return 0;
  }
  const md = renderMarkdown(m);
  const outArg = argOf(argv, 'out');
  if (outArg && outArg !== true) {
    const file = path.resolve(root, outArg);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, md, 'utf8');
    console.log(file);
  } else {
    process.stdout.write(md);
  }
  return 0;
}

const isMain = process.argv[1] && process.argv[1].endsWith('outcome-metrics.mjs');
if (isMain) process.exit(main());
