import fs from 'node:fs';
import path from 'node:path';
import { readManifest } from '../install/manifest.mjs';
import { readKitVersion } from '../install/version.mjs';
import { runGovernanceProbes, toGateVerdict } from '../governance/probes.mjs';
import { findSkillDatasets } from '../skills/eval-harness.mjs';
import { computeAiDoraMetrics } from '../install/metrics.mjs';
import { queryMcpAudit } from '../install/mcp-gateway.mjs';
import { listRuntimeStates } from '../runtime/hybrid-runtime.mjs';
import { computeRuntimeStats } from '../runtime/runtime-stats.mjs';
import { box, cyan, green, red, yellow, bold, dim } from './ansi.mjs';

function collectHudDagSummary(absTarget) {
  const runsDir = path.join(absTarget, '.agents', 'cache', 'dag-runs');
  if (!fs.existsSync(runsDir)) return null;
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  const snaps = [];
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
      if (data && typeof data === 'object' && typeof data.runId === 'string') {
        snaps.push(data);
      }
    } catch {
      // ignore corrupt snapshot
    }
  }
  if (snaps.length === 0) return null;
  snaps.sort((a, b) => String(a.updatedAt || a.startedAt || '').localeCompare(String(b.updatedAt || b.startedAt || '')));
  const latest = snaps[snaps.length - 1];
  let pendingApprovals = 0;
  let selfHealRecovered = 0;
  for (const node of Object.values(latest.nodes || {})) {
    if (String(node?.status || '').toUpperCase() === 'AWAITING_APPROVAL') pendingApprovals += 1;
    if (node?.healed) selfHealRecovered += 1;
  }
  const budgetState = latest.budget?.state || null;
  return {
    totalRuns: snaps.length,
    latestRunId: latest.runId,
    latestPipeline: latest.pipeline || latest.pipelineDefinition?.name || latest.runId,
    latestStatus: String(latest.status || 'PENDING').toUpperCase(),
    pendingApprovals,
    budgetTokens: Number(budgetState?.tokensUsed ?? budgetState?.totalTokens ?? 0),
    budgetCostUsd: Number(budgetState?.costUsd ?? budgetState?.totalCostUsd ?? 0),
    budgetDegraded: Boolean(budgetState?.degraded),
    budgetExceeded: Boolean(budgetState?.exceeded),
    selfHealRecovered,
  };
}

function collectHudRuntimeSummary(absTarget) {
  const states = listRuntimeStates(absTarget);
  const guardAudit = queryMcpAudit(absTarget, { days: 7, server: 'flow-kit-guard', limit: 2000 });
  if (!states.length && !guardAudit.entries.length) return null;
  const stats = computeRuntimeStats(states);
  const sorted = [...states].sort((a, b) => String(a.updatedAt || a.startedAt || '').localeCompare(String(b.updatedAt || b.startedAt || '')));
  const latest = sorted[sorted.length - 1] || null;
  let guardAllowed = 0;
  let guardDenied = 0;
  for (const entry of guardAudit.entries) {
    if (entry.decision === 'ALLOWED') guardAllowed += 1;
    else guardDenied += 1;
  }
  return {
    totalRuns: stats.runs,
    passRate: stats.passRate,
    byStatus: stats.byStatus,
    latestRunId: latest?.runId || null,
    latestStatus: latest?.status || null,
    latestGoal: latest?.goal || null,
    latestSteps: Array.isArray(latest?.steps) ? latest.steps.length : 0,
    totalTokens: stats.usage.totalTokens,
    totalCostUsd: stats.usage.costUsd,
    guardCalls: guardAudit.entries.length,
    guardAllowed,
    guardDenied,
  };
}

/**
 * 汇总当前项目的全景运行时状态数据（用于终端实时多智能体看板）
 */
export function gatherHudState(target, t, { cache = null, now = Date.now(), ttlMs = 30000 } = {}) {
  const absTarget = path.resolve(target || process.cwd());
  const manifest = readManifest(absTarget) || {};
  let kitVersion = 'unknown';
  try {
    kitVersion = readKitVersion();
  } catch {
    // fallback
  }

  // 1. 宿主与模型网格信息
  let modelRoles = { primary: 'auto', worker: 'auto', fast: 'auto' };
  const localRolesPath = path.join(absTarget, '.agents', 'config', 'model-roles.local.json');
  const baseRolesPath = path.join(absTarget, '.agents', 'config', 'model-roles.json');

  if (fs.existsSync(localRolesPath)) {
    try {
      modelRoles = { ...modelRoles, ...JSON.parse(fs.readFileSync(localRolesPath, 'utf8')) };
    } catch {
      /* 本地角色配置坏读时保留 auto 缺省展示 */
    }
  } else if (fs.existsSync(baseRolesPath)) {
    try {
      modelRoles = { ...modelRoles, ...JSON.parse(fs.readFileSync(baseRolesPath, 'utf8')) };
    } catch {
      /* 基础角色配置坏读时保留 auto 缺省展示 */
    }
  }

  const hosts = manifest.hosts || [];
  const engineInfo = {
    projectName: manifest.projectName || path.basename(absTarget),
    target: absTarget,
    kitVersion,
    manifestVersion: manifest.version || 'unversioned',
    language: manifest.language || 'zh-CN',
    tier: manifest.tier || 'standard',
    packs: Array.isArray(manifest.packs) ? manifest.packs : [],
    hardened: Boolean(manifest.hardened),
    hosts,
    models: modelRoles,
  };

  // 2. 零信任质量门禁与哨兵状态
  // 3. 多智能体交接网格 (Handoff Mesh)
  // 这两段（门禁全量守卫 + RSA 验签）较昂贵：传入 cache 时按 TTL 复用。
  let gateResult;
  let handoffStats;
  const cacheFresh = cache != null && cache.at != null && now - cache.at < ttlMs;

  if (cacheFresh) {
    gateResult = cache.gate;
    handoffStats = cache.handoffs;
  } else {
    // 与 gate 同口径：hud 不联网，远程策略对账只在 doctor 执行。
    const probeBatch = runGovernanceProbes({ target: absTarget, policy: { sync: false }, t });
    gateResult = toGateVerdict(probeBatch, { strict: false });
    handoffStats = probeBatch.handoffs;

    if (cache != null) {
      cache.at = now;
      cache.gate = gateResult;
      cache.handoffs = handoffStats;
    }
  }

  // 4. 技能套件评测基准 (Skills Benchmark)
  let installedSkillsCount = 0;
  const skillsDir = path.join(absTarget, '.agents', 'skills');
  if (fs.existsSync(skillsDir)) {
    try {
      installedSkillsCount = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
    } catch {
      /* 技能目录不可读按 0 计，HUD 不因可读性报错 */
    }
  }

  const datasets = findSkillDatasets(absTarget);
  let evalLogStats = { total: 0, passed: 0, failed: 0, passRate: null };
  const evalLogPath = path.join(absTarget, '.agents', 'evals', 'eval-log.json');
  if (fs.existsSync(evalLogPath)) {
    try {
      const evalLog = JSON.parse(fs.readFileSync(evalLogPath, 'utf8'));
      const entries = evalLog.entries || [];
      const passed = entries.filter((e) => e.outcome === 'pass').length;
      const failed = entries.filter((e) => e.outcome === 'fail').length;
      evalLogStats = {
        total: entries.length,
        passed,
        failed,
        passRate: entries.length > 0 ? Math.round((passed / entries.length) * 1000) / 10 : null,
      };
    } catch {
      /* 评测日志坏读时展示空统计，不阻塞 HUD */
    }
  }

  const skillsBenchmark = {
    installedSkillsCount,
    datasetsCount: datasets.length,
    evals: evalLogStats,
  };

  // 5. AI-DORA 质量效能遥测
  let doraMetrics = null;
  try {
    doraMetrics = computeAiDoraMetrics(absTarget, { days: 30 });
  } catch {
    doraMetrics = { dora: { tier: 'N/A', cfr: 0, mttrSec: null, passRate: null } };
  }

  return {
    engine: engineInfo,
    gate: gateResult,
    handoffs: handoffStats,
    skills: skillsBenchmark,
    dora: doraMetrics,
    dag: collectHudDagSummary(absTarget),
    runtime: collectHudRuntimeSummary(absTarget),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * 格式化渲染 HUD 看板视图 (ANSI 字符高亮与圆角卡片)
 */
export function renderHudView(state, t) {
  const { engine, gate, handoffs, skills, dora } = state;
  const out = [];

  // 顶层 Header
  const titleText = `${bold(cyan('🛰️  AGENTIC FLOW KIT'))} ${dim('│')} ${bold('LIVE MULTI-AGENT & SHIELD HUD')} ${dim(`v${engine.kitVersion}`)}`;
  const timeStr = dim(new Date(state.updatedAt).toLocaleTimeString());
  out.push(`\n${titleText}  ${timeStr}\n`);

  // Panel 1: Engine Core & Model Roles
  const hostsStr = engine.hosts.length ? engine.hosts.map((h) => cyan(h)).join(', ') : dim('(none)');
  const packsStr = engine.packs?.length ? engine.packs.map((p) => cyan(p)).join(', ') : dim('none');
  const modeStr = engine.hardened ? red('🔒 hardened') : green('standard');
  const engineLines = [
    `Project : ${bold(engine.projectName)} ${dim(`(${engine.target})`)}`,
    `Engine  : Tier: ${bold(engine.tier)}  ${dim('│')}  Packs: ${packsStr}  ${dim('│')}  Mode: ${modeStr}  ${dim('│')}  Hosts: ${hostsStr}`,
    `Models  : ${cyan('[primary]')} ${engine.models.primary || 'auto'}  ${dim('│')}  ${cyan('[worker]')} ${engine.models.worker || 'auto'}  ${dim('│')}  ${cyan('[fast]')} ${engine.models.fast || 'auto'}`,
  ];
  out.push(...box(bold('AI Engine & Model Mesh'), engineLines));
  out.push('');

  // Panel 2: Guard Rails (7 Sentinels)
  const guardLines = [];
  for (const g of gate.guards) {
    let icon = green('✔');
    let tag = green('[PASS]');
    if (g.status === 'failed') {
      icon = red('✖');
      tag = red('[FAIL]');
    } else if (g.status === 'warned') {
      icon = yellow('⚠');
      tag = yellow('[WARN]');
    } else if (g.status === 'skipped') {
      icon = dim('○');
      tag = dim('[SKIP]');
    }
    const titlePadded = g.title.padEnd(32, ' ');
    guardLines.push(`${icon} ${tag} ${titlePadded} : ${g.reason || ''}`);
  }
  const gateVerdict = gate.passed ? green('● APPROVED') : red('● REJECTED');
  out.push(...box(`${bold('Zero-Trust Guard Rails')} ${dim('│')} ${gateVerdict}`, guardLines));
  out.push('');

  // Panel 3: Active Multi-Agent Mesh & Hand-offs
  const contamStatus = handoffs.clean
    ? green('✔ Clean (0 tampered envelopes)')
    : red(`✖ Compromised (${handoffs.tampered} tampered envelopes detected!)`);
  const handoffLines = [
    `Envelopes : ${bold(handoffs.total)} total  ${dim('│')}  Pending: ${yellow(handoffs.pending)}  ${dim('│')}  Accepted: ${green(handoffs.accepted)}  ${dim('│')}  Completed: ${cyan(handoffs.completed)}`,
    `Integrity : ${contamStatus}`,
  ];
  if (handoffs.warned) {
    handoffLines.push(`Warnings  : ${yellow(`⚠ ${handoffs.warned} envelope(s) with suspicious directives`)}`);
  }
  out.push(...box(bold('🤝 Multi-Agent Task Mesh & Handoffs'), handoffLines));
  out.push('');

  // Panel 4: Skills Benchmark & Regression
  const passRateStr = skills.evals.passRate != null
    ? (skills.evals.passRate >= 80 ? green(`${skills.evals.passRate}%`) : red(`${skills.evals.passRate}%`))
    : dim('N/A (No eval log)');
  const skillLines = [
    `Registered Skills : ${bold(skills.installedSkillsCount)} installed  ${dim('│')}  Datasets: ${bold(skills.datasetsCount)} defined`,
    `Eval Benchmark    : ${bold(skills.evals.total)} evaluated  ${dim('│')}  Passed: ${green(skills.evals.passed)}  ${dim('│')}  Failed: ${red(skills.evals.failed)}  ${dim('│')}  Pass Rate: ${passRateStr}`,
  ];
  out.push(...box(bold('🧪 Skills Benchmark & Eval Suite'), skillLines));
  out.push('');

  // Panel 5: AI-DORA Telemetry
  const d = dora.dora || {};
  let tierBadge = bold(d.tier || 'N/A');
  if (d.tier === 'Elite') tierBadge = bold(green('⭐ Elite'));
  else if (d.tier === 'High') tierBadge = bold(cyan('High'));
  else if (d.tier === 'Medium') tierBadge = bold(yellow('Medium'));
  else if (d.tier === 'Low') tierBadge = bold(red('Low'));

  const cfrStr = d.cfr != null ? (d.cfr === 0 ? green(`${d.cfr}%`) : red(`${d.cfr}%`)) : dim('N/A');
  const mttrStr = d.mttrSec != null ? `${d.mttrSec}s` : dim('N/A');
  const pipePassStr = d.passRate != null ? (d.passRate >= 80 ? green(`${d.passRate}%`) : red(`${d.passRate}%`)) : dim('N/A');

  const doraLines = [
    `Quality Tier  : ${tierBadge}  ${dim('│')}  Change Failure Rate (CFR): ${cfrStr}`,
    `MTTR Recovery : ${mttrStr}  ${dim('│')}  Pipeline Pass Rate: ${pipePassStr}`,
  ];
  out.push(...box(bold('📊 AI-DORA Telemetry & Resilience (30 Days)'), doraLines));

  // Panel 6 (Optional): DAG Pipeline & Budget Summary
  if (state.dag) {
    const dagStatus = state.dag.latestStatus;
    const statusBadge = dagStatus === 'COMPLETED'
      ? green(dagStatus)
      : (dagStatus === 'REJECTED' || dagStatus === 'FAILED' ? red(dagStatus) : yellow(dagStatus));
    const budgetFlag = state.dag.budgetExceeded
      ? red('EXCEEDED')
      : (state.dag.budgetDegraded ? yellow('DEGRADED') : green('OK'));
    const dagLines = [
      `Latest Run : ${bold(state.dag.latestPipeline)} (${dim(state.dag.latestRunId)})  ${dim('│')}  Status: ${statusBadge}  ${dim('│')}  Total Runs: ${bold(state.dag.totalRuns)}`,
      `Approvals  : ${state.dag.pendingApprovals > 0 ? yellow(`${state.dag.pendingApprovals} pending`) : green('0 pending')}  ${dim('│')}  Budget: ${bold(state.dag.budgetTokens)} tok ($${state.dag.budgetCostUsd.toFixed(4)}) [${budgetFlag}]  ${dim('│')}  Healed: ${cyan(state.dag.selfHealRecovered)}`,
    ];
    out.push('');
    out.push(...box(bold('⚡ DAG Pipeline & Budget'), dagLines));
  }

  // Panel 7 (Optional): L2 Hybrid Runtime & Guard MCP
  if (state.runtime) {
    const rt = state.runtime;
    const passStr = rt.passRate != null
      ? (rt.passRate >= 80 ? green(`${rt.passRate}%`) : yellow(`${rt.passRate}%`))
      : dim('N/A');
    const latestStatus = rt.latestStatus
      ? (rt.latestStatus === 'done' ? green(rt.latestStatus) : (rt.latestStatus === 'blocked' ? red(rt.latestStatus) : yellow(rt.latestStatus)))
      : dim('none');
    const guardDeniedStr = rt.guardDenied > 0 ? red(`${rt.guardDenied} denied`) : green('0 denied');
    const rtLines = [
      `Runs       : ${bold(rt.totalRuns)} total (done ${green(rt.byStatus.done)} / stopped ${yellow(rt.byStatus.stopped)} / blocked ${red(rt.byStatus.blocked)})  ${dim('│')}  Pass: ${passStr}`,
      `Latest     : ${rt.latestRunId ? `${bold(rt.latestRunId)} [${latestStatus}, ${rt.latestSteps} steps]` : dim('none')}  ${dim('│')}  Usage: ${bold(rt.totalTokens)} tok ($${rt.totalCostUsd.toFixed(4)})`,
      `Guard MCP  : ${bold(rt.guardCalls)} calls (7d)  ${dim('│')}  Allowed: ${green(rt.guardAllowed)}  ${dim('│')}  Denied: ${guardDeniedStr}`,
    ];
    out.push('');
    out.push(...box(bold('🤖 L2 Hybrid Runtime & Guard MCP'), rtLines));
  }

  // 底部提示
  out.push(`\n${dim('────────────────────────────────────────────────────────────────────────────')}`);
  out.push(`${dim('  Controls: Press [q] or [Ctrl+C] to quit live view  │  Status: ')}${gateVerdict}\n`);

  return out.join('\n');
}

export function createHud({ target, t, lang = 'zh-CN', interval = 2, gateTtlMs = 30000,
  inputStream = process.stdin, outputStream = process.stdout, proc = process } = {}) {
  return { watch: () => hudWatchLoop({ target, t, lang, interval, gateTtlMs, inputStream, outputStream, proc }) };
}

/**
 * 终端交互实时刷新循环 (Watch Mode)
 */
export async function hudWatchLoop({
  target,
  t,
  lang = 'zh-CN',
  interval = 2,
  gateTtlMs = 30000,
  inputStream = process.stdin,
  outputStream = process.stdout,
  proc = process,
}) {
  // 非 TTY 或重定向输出时降级为快照输出（审查遗留批 2026-11-23：
  // 退出码对齐快照口径，按聚合 gate 结果返回而非恒 0）
  if (!inputStream.isTTY || !outputStream.isTTY) {
    const state = gatherHudState(target, t);
    outputStream.write(renderHudView(state, t) + '\n');
    return state.gate.passed ? 0 : 1;
  }

  let running = true;
  let timer = null;
  // watch 会话级缓存：昂贵段（门禁守卫 + handoff 验签）按 TTL 刷新
  const cache = {};

  const cleanup = () => {
    running = false;
    if (timer) clearInterval(timer);
    if (inputStream.isTTY && typeof inputStream.setRawMode === 'function') {
      try {
        inputStream.setRawMode(false);
        inputStream.pause();
      } catch {
        /* 终端恢复失败不阻断退出 */
      }
    }
    outputStream.write('\x1b[?25h\n'); // 恢复显示终端光标
    detachProcessHandlers();
  };

  // 信号终止不经过 Promise 退出路径：注册恢复，避免 raw mode 与隐藏光标留在终端
  const TERMINATION_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  const onExit = () => {
    try {
      cleanup();
    } catch {
      /* exit 清理失败不阻断进程退出 */
    }
  };
  const detachProcessHandlers = () => {
    proc.removeListener('exit', onExit);
    for (const signal of TERMINATION_SIGNALS) proc.removeListener(signal, onSignal);
  };
  const onSignal = (signal) => {
    try {
      cleanup();
    } catch {
      /* 信号清理失败不阻断按退出码退出 */
    }
    const exitCode = SIGNAL_EXIT_CODES[signal] ?? 1;
    // win32 没有可重发的 POSIX 信号：kill(pid, 'SIGHUP') 会抛 ENOSYS，改按惯例 128+signum 退出
    if (proc.platform === 'win32') {
      proc.exit(exitCode);
      return;
    }
    try {
      proc.kill(proc.pid, signal);
    } catch {
      proc.exit(exitCode);
    }
  };
  proc.on('exit', onExit);
  for (const signal of TERMINATION_SIGNALS) proc.on(signal, onSignal);

  const redraw = () => {
    if (!running) return;
    try {
      const state = gatherHudState(target, t, { cache, ttlMs: gateTtlMs });
      const view = renderHudView(state, t);
      // 清全屏并重置光标到左上角，隐藏光标防抖动
      outputStream.write('\x1b[2J\x1b[H\x1b[?25l' + view + '\n');
    } catch {
      // 容错防崩
    }
  };

  // 首帧立即渲染
  redraw();
  timer = setInterval(redraw, interval * 1000);

  // 监听按键退出：q / Q / ESC / Ctrl+C
  return new Promise((resolve) => {
    const onData = (data) => {
      const str = String(data);
      if (str === 'q' || str === 'Q' || str === '\x03' || str === '\x1b') {
        cleanup();
        inputStream.removeListener('data', onData);
        resolve(0);
      }
    };

    if (inputStream.isTTY && typeof inputStream.setRawMode === 'function') {
      try {
        inputStream.setRawMode(true);
        inputStream.resume();
        inputStream.on('data', onData);
      } catch {
        cleanup();
        resolve(0);
      }
    } else {
      resolve(0);
    }
  });
}
