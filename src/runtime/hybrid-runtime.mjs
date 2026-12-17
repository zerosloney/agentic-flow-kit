// Hybrid Runtime — L2：引擎拥有任务循环，模型步骤委托给外部 Agent CLI。
//
// 边界：
//   - 引擎负责：任务状态、上下文装配、步骤派发、验证、失败回流、预算、断点续跑、报告。
//   - 宿主 CLI 负责：单步内的模型推理与工具微循环（claude / codex / gemini / cmd: / stdio:）。
//   - 引擎不调用模型 API；每个 step 通过 agent-executor 的 receipt 交换结果。
//
// 状态落 .agents/cache/runtime/<runId>.json（运行态、gitignore、可重建）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildCodeIndex, queryCodeIndex } from './code-index.mjs';
import { recordRuntimeLedgers } from './run-ledger.mjs';
import { writeAtomicSync } from '../install/atomic.mjs';
import { parseSelectorOutput } from './verify-plan.mjs';
import { queryMcpAudit } from '../install/mcp-gateway.mjs';
import {
  createAgentExecutorAdapter,
  tokenizeCommandLine,
  resolveWindowsExecutable,
  validateWindowsArgv,
} from '../workflow/agent-executor.mjs';

export const RUNTIME_STATE_REL = path.join('.agents', 'cache', 'runtime');
export const DEFAULT_LIMITS = Object.freeze({
  maxSteps: 6,
  maxCostUsd: null,
  maxTokens: null,
  maxDurationMs: 30 * 60 * 1000,
  timeoutMs: 120000,
});

function stateDir(target) {
  return path.join(target, RUNTIME_STATE_REL);
}

function statePath(target, runId) {
  return path.join(stateDir(target), `${runId}.json`);
}

function clampText(text, maxChars) {
  const s = String(text || '');
  return s.length > maxChars ? `${s.slice(0, maxChars)}\n… (truncated ${s.length - maxChars} chars)` : s;
}

function git(target, args) {
  const r = spawnSync('git', args, { cwd: target, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  return String(r.stdout || '').trim();
}

function readBounded(target, rel, maxChars = 4000) {
  try {
    return clampText(fs.readFileSync(path.join(target, rel), 'utf8'), maxChars);
  } catch {
    return '';
  }
}

export function buildRuntimeDiff(target, files, { maxChars = 4000, maxFiles = 10 } = {}) {
  const list = [...new Set((files || []).map((f) => String(f || '').replace(/\\/g, '/')))].filter(Boolean).slice(0, maxFiles);
  if (!list.length) return '';
  const r = spawnSync('git', ['diff', 'HEAD', '-U2', '--', ...list], {
    cwd: target, encoding: 'utf8', windowsHide: true,
  });
  const text = r.status === 0 ? String(r.stdout || '').trim() : '';
  const status = spawnSync('git', ['status', '--porcelain', '--', ...list], {
    cwd: target, encoding: 'utf8', windowsHide: true,
  });
  const untracked = String(status.stdout || '').split(/\r?\n/)
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3).replace(/^"|"$/g, ''));
  if (!text && !untracked.length) return '';
  const header = untracked.length ? `untracked: ${untracked.join(', ')}\n\n` : '';
  return clampText(`${header}${text}`.trim(), maxChars);
}

export function createRunId(goal) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const hash = createHash('sha256').update(`${goal}\0${Date.now()}`).digest('hex').slice(0, 6);
  return `${stamp}-${hash}`;
}

export function readRuntimeState(target, runId) {
  const file = statePath(target, runId);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    // 损坏状态不得当成“没有状态”：否则断点续跑会静默重启并丢失进度。
    throw new Error(`runtime state corrupted: ${path.relative(target, file)} (${err.message})`);
  }
}

export function listRuntimeStates(target) {
  const dir = stateDir(target);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      return null;
    }
  }).filter(Boolean);
}

export function writeRuntimeState(target, state) {
  const file = statePath(target, state.runId);
  writeAtomicSync(file, `${JSON.stringify(state, null, 2)}\n`);
  return file;
}

export function buildRuntimeContext(target, { goal, history = [], verification = null, codeIndex = null, maxChars = 12000 } = {}) {
  const status = git(target, ['status', '--porcelain']) || '';
  const head = git(target, ['log', '-1', '--format=%h %s']) || '';
  const top = (() => {
    try {
      return fs.readdirSync(target).filter((n) => !n.startsWith('.')).slice(0, 40).join(', ');
    } catch {
      return '';
    }
  })();
  const agents = readBounded(target, 'AGENTS.md', 4000);
  const changedFiles = [...new Set(history.flatMap((step) => step.touchedFiles || []))];
  const code = codeIndex
    ? queryCodeIndex(codeIndex, { goal, changedFiles, limit: 8 })
    : null;
  const diff = buildRuntimeDiff(target, changedFiles);
  const context = {
    goal,
    repo: {
      head,
      status: clampText(status, 4000),
      topLevel: top,
    },
    history: history.slice(-5).map((step) => ({
      index: step.index,
      action: step.action,
      ok: step.ok,
      summary: clampText(step.summary, 600),
      touchedFiles: step.touchedFiles || [],
      error: step.error || null,
    })),
    lastVerification: verification
      ? {
        ok: verification.ok,
        command: verification.command || null,
        status: verification.status ?? null,
        stdout: clampText(verification.stdout, 3000),
        stderr: clampText(verification.stderr, 2000),
      }
      : null,
    agents: clampText(agents, 4000),
    ...(diff ? { diff } : {}),
    ...(code && code.files.length ? { code } : {}),
  };
  return fitRuntimeContext(context, { maxChars, agentsFull: agents });
}

// 裁剪顺序：代码片段 → diff → 历史/AGENTS → 文件与符号数量。
// 先丢最“可重建”的细节，保证 goal、验证输出和 touchedFiles 留到最后。
export function fitRuntimeContext(context, { maxChars = 12000, agentsFull = '' } = {}) {
  const size = (ctx) => JSON.stringify(ctx).length;
  let ctx = context;
  if (size(ctx) <= maxChars) return ctx;
  if (ctx.code) {
    ctx = { ...ctx, code: { ...ctx.code, files: ctx.code.files.map(({ snippets, ...rest }) => rest) } };
  }
  if (size(ctx) <= maxChars) return ctx;
  if (ctx.diff) ctx = { ...ctx, diff: clampText(ctx.diff, 1200) };
  if (size(ctx) <= maxChars) return ctx;
  ctx = { ...ctx, history: ctx.history.slice(-2), agents: clampText(agentsFull, 1200) };
  if (size(ctx) <= maxChars) return ctx;
  if (ctx.code) {
    ctx = { ...ctx, code: { ...ctx.code, files: ctx.code.files.slice(0, 5), symbols: ctx.code.symbols.slice(0, 12) } };
  }
  return ctx;
}

function runArgv(argv, { cwd, timeoutMs = 120000, display = null } = {}) {
  const command = display || argv.join(' ');
  const binary = process.platform === 'win32' ? resolveWindowsExecutable(argv[0]) : argv[0];
  if (!binary) return { ok: false, status: null, command, stdout: '', stderr: '', error: `command not found: ${argv[0]}` };
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const common = { cwd, shell: false, encoding: 'utf8', timeout: timeoutMs, windowsHide: true };
  let res;
  if (isCmdShim) {
    const fullArgv = [binary, ...argv.slice(1)];
    const problem = validateWindowsArgv(fullArgv);
    if (problem) return { ok: false, status: null, command, stdout: '', stderr: '', error: problem };
    res = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${fullArgv.map((a) => `"${a}"`).join(' ')}"`], {
      ...common, windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(binary, argv.slice(1), common);
  }
  return {
    ok: res.status === 0 && !res.error,
    status: res.status,
    command,
    stdout: clampText(res.stdout, 8000),
    stderr: clampText(res.stderr, 4000),
    ...(res.error ? { error: res.error.message } : {}),
  };
}

function runTokenized(command, { cwd, timeoutMs = 120000 } = {}) {
  return runArgv(tokenizeCommandLine(command), { cwd, timeoutMs, display: command });
}

export function runVerification(target, command, { timeoutMs = 120000 } = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) return { ok: null, skipped: 'no-verification-command', command: null };
  try {
    return runTokenized(cmd, { cwd: target, timeoutMs });
  } catch (err) {
    return { ok: false, status: null, command: cmd, stdout: '', stderr: '', error: err.message };
  }
}

// 影响面选测：调用计划里的 selector，失败/输出不可解析一律回退全量。
export function chooseVerification(target, plan, { changedFiles = [], timeoutMs = 120000 } = {}) {
  const commands = plan?.commands || [];
  if (!commands.length) return { mode: 'none', reason: 'no-verification-command', commands };
  if (!plan?.impact) return { mode: 'full', reason: 'no-selector', commands };
  const files = [...new Set(changedFiles.map((f) => String(f || '').replace(/\\/g, '/')))].filter(Boolean)
    .slice(0, plan.impact.maxFiles || 20);
  if (!files.length) return { mode: 'full', reason: 'no-changed-files', commands };
  let argv;
  try {
    argv = tokenizeCommandLine(plan.impact.command);
  } catch (err) {
    return { mode: 'fallback-full', reason: `invalid-selector: ${err.message}`, commands };
  }
  argv.push(plan.impact.filesFlag || '--files', files.join(','));
  const r = runArgv(argv, { cwd: target, timeoutMs: plan.impact.timeoutMs || timeoutMs });
  if (!r.ok) return { mode: 'fallback-full', reason: `selector-exit-${r.status ?? 'error'}`, commands };
  const decision = parseSelectorOutput(r.stdout);
  return { ...decision, commands: decision.mode === 'selected' ? decision.commands : commands };
}

export function runVerificationSet(target, commands, { timeoutMs = 120000, toolGateway = null } = {}) {
  const list = (commands || []).map((c) => String(c || '').trim()).filter(Boolean);
  if (!list.length) return { ok: null, skipped: 'no-verification-command', command: null, commands: [] };
  const results = [];
  for (const command of list) {
    let r;
    if (toolGateway) {
      const g = toolGateway.call('guard_shell', { command });
      r = {
        ok: g.ok,
        status: g.status ?? null,
        command,
        stdout: g.stdout || '',
        stderr: g.stderr || '',
        guardDecision: g.decision || null,
        ...(g.reason ? { error: g.reason } : {}),
      };
    } else {
      r = runVerification(target, command, { timeoutMs });
    }
    results.push(r);
    if (r.ok !== true) break;
  }
  const failed = results.find((r) => r.ok !== true);
  const denied = results.find((r) => r.guardDecision && /^DENIED/.test(r.guardDecision));
  return {
    ok: failed ? false : true,
    command: list.join(' && '),
    commands: results,
    ...(failed && results.length < list.length ? { skippedCommands: list.slice(results.length) } : {}),
    status: failed?.status ?? 0,
    stdout: clampText(results.map((r) => `$ ${r.command}\n${r.stdout || ''}`).join('\n'), 8000),
    stderr: clampText(results.map((r) => `$ ${r.command}\n${r.stderr || ''}`).join('\n'), 4000),
    guardDecision: denied?.guardDecision || results.find((r) => r.guardDecision)?.guardDecision || null,
  };
}

function normalizeUsage(receipt) {
  const u = receipt?.usage || {};
  return {
    inputTokens: Number(u.inputTokens) || 0,
    outputTokens: Number(u.outputTokens) || 0,
    totalTokens: Number(u.totalTokens) || (Number(u.inputTokens) || 0) + (Number(u.outputTokens) || 0),
    costUsd: Number(u.costUsd) || 0,
  };
}

function sumUsage(total, usage) {
  total.inputTokens += usage.inputTokens;
  total.outputTokens += usage.outputTokens;
  total.totalTokens += usage.totalTokens;
  total.costUsd += usage.costUsd;
  return total;
}

function budgetStopReason(state, limits, startedAt) {
  if (state.steps.length >= limits.maxSteps) return 'max-steps';
  if (limits.maxTokens != null && state.usage.totalTokens > limits.maxTokens) return 'max-tokens';
  if (limits.maxCostUsd != null && state.usage.costUsd > limits.maxCostUsd) return 'max-cost';
  if (limits.maxDurationMs != null && Date.now() - startedAt > limits.maxDurationMs) return 'max-duration';
  return null;
}

export async function runHybridRuntime({
  target = process.cwd(),
  goal,
  executorSpec = 'claude',
  verificationCommand = null,
  verificationCommands = null,
  verificationPlan = null,
  maxSteps = DEFAULT_LIMITS.maxSteps,
  maxCostUsd = DEFAULT_LIMITS.maxCostUsd,
  maxTokens = DEFAULT_LIMITS.maxTokens,
  maxDurationMs = DEFAULT_LIMITS.maxDurationMs,
  timeoutMs = DEFAULT_LIMITS.timeoutMs,
  runId = null,
  resume = false,
  toolGateway = null,
  codeIndex = true,
} = {}) {
  const targetAbs = path.resolve(target);
  if (!goal || !String(goal).trim()) throw new Error('goal is required');
  const id = runId || createRunId(goal);
  const startedAt = Date.now();
  const existing = resume && runId ? readRuntimeState(targetAbs, id) : null;
  const state = existing || {
    version: 1,
    runId: id,
    goal: String(goal).trim(),
    executor: String(executorSpec || 'claude'),
    verificationCommand: verificationCommand || null,
    status: 'running',
    startedAt: new Date(startedAt).toISOString(),
    updatedAt: new Date(startedAt).toISOString(),
    steps: [],
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
    lastVerification: null,
    stopReason: null,
  };
  state.status = 'running';
  state.stopReason = null;
  const commands = Array.isArray(verificationCommands) && verificationCommands.length
    ? verificationCommands.map((c) => String(c || '').trim()).filter(Boolean)
    : (verificationCommand ? [String(verificationCommand)] : []);
  const planInput = verificationPlan
    ? { commands: verificationPlan.commands || commands, impact: verificationPlan.impact || null }
    : (state.verificationPlan || (commands.length ? { commands, impact: null } : null));
  const plannedCommands = Array.isArray(planInput?.commands)
    ? planInput.commands.map((c) => String(c || '').trim()).filter(Boolean)
    : [];
  const fallbackCommands = commands.length ? commands : (state.verificationCommand ? [state.verificationCommand] : []);
  const plan = plannedCommands.length
    ? { commands: plannedCommands, impact: planInput.impact || null }
    : { commands: fallbackCommands, impact: null };
  state.verificationPlan = { commands: plan.commands, impact: plan.impact };
  state.verificationCommands = plan.commands;
  state.verificationCommand = plan.commands[0] || null;
  state.codeIndex = codeIndex ? { enabled: true, fileCount: 0, generatedAt: null } : { enabled: false };
  if (toolGateway) {
    const q = toolGateway.usage?.() || {};
    state.guard = {
      role: toolGateway.role || null,
      engineVerification: true,
      ...(q.maxCalls != null ? { maxCalls: q.maxCalls } : {}),
      ...(Number.isFinite(q.used) ? { calls: q.used } : {}),
    };
  }
  const limits = { maxSteps, maxCostUsd, maxTokens, maxDurationMs };
  for (const command of plan.commands) {
    try {
      tokenizeCommandLine(String(command));
    } catch (err) {
      throw new Error(`invalid verification command: ${err.message}`);
    }
  }
  const adapter = createAgentExecutorAdapter(state.executor, { target: targetAbs, timeoutMs });

  for (let i = state.steps.length; i < maxSteps; i += 1) {
    const reason = budgetStopReason(state, limits, startedAt);
    if (reason) {
      state.status = 'stopped';
      state.stopReason = reason;
      break;
    }
    const stepNo = state.steps.length + 1;
    const index = codeIndex ? buildCodeIndex(targetAbs) : null;
    if (index) state.codeIndex = { enabled: true, fileCount: index.fileCount, generatedAt: index.generatedAt };
    const context = buildRuntimeContext(targetAbs, {
      goal: state.goal,
      history: state.steps,
      verification: state.lastVerification,
      codeIndex: index,
    });
    const node = {
      id: `step-${stepNo}`,
      role: 'coder',
      action: stepNo === 1 ? 'implement' : 'repair',
      title: state.goal,
      model: null,
      executor: null,
      meta: { step: stepNo, maxSteps },
    };
    if (toolGateway?.setContext) toolGateway.setContext({ runId: id, step: stepNo });
    const receipt = await adapter(node, {
      runId: id,
      attempts: stepNo,
      extraEnv: {
        FLOW_KIT_RUNTIME_RUN_ID: id,
        FLOW_KIT_RUNTIME_STEP: String(stepNo),
      },
      ticket: {
        goal: state.goal,
        step: stepNo,
        maxSteps,
        context,
        verification: state.lastVerification,
        instructions: [
          'Work only on the goal.',
          'Return a JSON receipt with summary, touchedFiles and evidence.',
          'If verification fails, diagnose and fix before reporting ok.',
        ],
      },
    });
    const attachStepGuardTrace = (stepObj) => {
      const stepTrace = collectRunGuardTrace(targetAbs, id, { step: stepObj.index });
      if (stepTrace.summary.calls > 0) {
        stepObj.guardTrace = {
          calls: stepTrace.summary.calls,
          allowed: stepTrace.summary.allowed,
          denied: stepTrace.summary.denied,
          tools: Object.keys(stepTrace.summary.byTool),
          denials: stepTrace.summary.denials,
        };
      }
    };
    const usage = normalizeUsage(receipt);
    sumUsage(state.usage, usage);
    const step = {
      index: stepNo,
      action: node.action,
      ok: Boolean(receipt.ok),
      summary: receipt.summary || '',
      touchedFiles: receipt.touchedFiles || [],
      artifacts: receipt.artifacts || [],
      evidence: receipt.evidence || {},
      error: receipt.error || receipt.reason || null,
      usage,
      executor: receipt.executorMeta || null,
      at: new Date().toISOString(),
    };
    attachStepGuardTrace(step);
    state.steps.push(step);
    state.updatedAt = new Date().toISOString();
    writeRuntimeState(targetAbs, state);

    if (receipt.rejected || receipt.suspended) {
      state.status = 'blocked';
      state.stopReason = receipt.reason || (receipt.rejected ? 'rejected' : 'suspended');
      break;
    }
    if (!receipt.ok) {
      // 非致命失败交给下一轮 repair；步数/预算由循环头统一裁决。
      continue;
    }

    const changedFiles = [...new Set(state.steps.flatMap((s) => s.touchedFiles || []))];
    const selection = chooseVerification(targetAbs, state.verificationPlan, { changedFiles, timeoutMs });
    const verification = runVerificationSet(targetAbs, selection.commands, { timeoutMs, toolGateway });
    verification.mode = selection.mode;
    verification.reason = selection.reason || null;
    if (selection.mode === 'selected') verification.selectedFrom = changedFiles.slice(0, 20);
    state.lastVerification = verification;
    attachStepGuardTrace(step);
    if (toolGateway?.usage) {
      const q = toolGateway.usage();
      state.guard = {
        role: toolGateway.role || null,
        engineVerification: true,
        ...(q.maxCalls != null ? { maxCalls: q.maxCalls } : {}),
        calls: q.used,
        ...(q.denied ? { denied: q.denied } : {}),
      };
    }
    state.updatedAt = new Date().toISOString();
    writeRuntimeState(targetAbs, state);

    if (verification.guardDecision && /^DENIED/.test(verification.guardDecision)) {
      state.status = 'blocked';
      state.stopReason = verification.guardDecision;
      break;
    }
    if (verification.ok === true) {
      state.status = 'done';
      break;
    }
    if (verification.ok === null) {
      // 没有验证命令：收据 ok 即视为完成，但明确标注未验证。
      state.status = 'done';
      state.stopReason = verification.skipped || 'unverified';
      break;
    }
    // 验证失败 → 下一轮 repair，把 stdout/stderr 通过 context 回喂。
  }

  if (state.status === 'running') {
    state.status = 'stopped';
    state.stopReason = budgetStopReason(state, limits, startedAt) || 'max-steps';
  }
  state.updatedAt = new Date().toISOString();
  state.finishedAt = state.finishedAt || new Date().toISOString();
  const ledger = recordRuntimeLedgers(targetAbs, state);
  state.ledger = {
    usage: ledger.usage.action,
    ...(ledger.usage.key ? { usageKey: ledger.usage.key } : {}),
    failure: ledger.failure.action,
    ...(ledger.failure.id ? { failureId: ledger.failure.id } : {}),
  };
  const fullTrace = collectRunGuardTrace(targetAbs, id);
  if (fullTrace.summary.calls > 0) {
    state.guardTraceSummary = {
      calls: fullTrace.summary.calls,
      allowed: fullTrace.summary.allowed,
      denied: fullTrace.summary.denied,
      byTool: fullTrace.summary.byTool,
    };
  }
  const file = writeRuntimeState(targetAbs, state);
  return { ...state, statePath: file };
}

export function renderRuntimeReport(state) {
  const lines = [];
  lines.push(`# Runtime — ${state.runId}`);
  lines.push('');
  lines.push(`- goal: ${state.goal}`);
  lines.push(`- executor: \`${state.executor}\``);
  lines.push(`- status: **${state.status}**${state.stopReason ? ` (${state.stopReason})` : ''}`);
  lines.push(`- steps: ${state.steps.length}`);
  lines.push(`- tokens: ${state.usage.totalTokens}；cost: ${state.usage.costUsd} USD`);
  if (state.codeIndex?.enabled) lines.push(`- code index: ${state.codeIndex.fileCount} files`);
  if (state.guard || state.guardTraceSummary) {
    const gt = state.guardTraceSummary;
    const roleStr = state.guard?.role ? `role=${state.guard.role}` : 'guard';
    const quotaStr = state.guard?.maxCalls != null ? `；quota ${state.guard.calls || 0}/${state.guard.maxCalls}` : '';
    const traceStr = gt ? `；trace ${gt.calls} calls (allowed ${gt.allowed}, denied ${gt.denied})` : '';
    lines.push(`- guard: ${roleStr}${quotaStr}${traceStr}`);
  }
  if (state.ledger?.usage === 'written') lines.push(`- ledger: usage.jsonl（${state.status === 'done' ? 'pass' : 'fail'}）${state.ledger.failure === 'written' ? '；session-log failure' : ''}`);
  if (state.lastVerification) {
    const v = state.lastVerification;
    const mode = v.mode ? `；mode: ${v.mode}` : '';
    lines.push(`- verification: ${v.ok === true ? 'pass' : v.ok === null ? 'skipped' : 'fail'}${mode}${v.command ? `；\`${v.command}\`` : ''}`);
    if ((v.commands || []).length > 1) {
      for (const c of v.commands) lines.push(`  - ${c.ok === true ? 'pass' : 'fail'} \`${c.command}\``);
      for (const c of v.skippedCommands || []) lines.push(`  - skipped \`${c}\``);
    }
  }
  lines.push('');
  lines.push('| # | action | ok | summary | touched |');
  lines.push('|---|---|---|---|---|');
  for (const step of state.steps) {
    const guardSuffix = step.guardTrace?.calls ? ` [guard:${step.guardTrace.calls}/${step.guardTrace.denied}deny]` : '';
    lines.push(`| ${step.index} | ${step.action} | ${step.ok ? 'Y' : 'N'} | ${String(step.summary || step.error || '').replace(/\|/g, '\\|').slice(0, 120)}${guardSuffix} | ${(step.touchedFiles || []).join(', ')} |`);
  }
  return `${lines.join('\n')}\n`;
}

export function collectRunGuardTrace(target, runId, { step = null, limit = 500 } = {}) {
  if (!runId) {
    return { events: [], summary: { calls: 0, allowed: 0, denied: 0, byTool: {}, denials: [] } };
  }
  const { entries } = queryMcpAudit(target, {
    days: 0,
    server: 'flow-kit-guard',
    runId,
    ...(step != null ? { step } : {}),
    limit,
  });
  const events = [...entries].reverse();
  let allowed = 0;
  let denied = 0;
  const byTool = {};
  const denials = [];
  for (const entry of events) {
    const tool = String(entry.tool || 'unknown');
    byTool[tool] = (byTool[tool] || 0) + 1;
    if (entry.decision === 'ALLOWED') {
      allowed += 1;
    } else {
      denied += 1;
      denials.push({
        step: entry.step ?? null,
        tool,
        decision: entry.decision || 'DENIED',
        reason: entry.reason || null,
        timestamp: entry.timestamp,
      });
    }
  }
  return {
    events,
    summary: { calls: events.length, allowed, denied, byTool, denials },
  };
}

export function renderRuntimeTrace(state, trace) {
  const lines = [];
  lines.push(`# Runtime Trace — ${state.runId}`);
  lines.push('');
  lines.push(`- goal: ${state.goal}`);
  lines.push(`- executor: \`${state.executor}\``);
  lines.push(`- status: **${state.status}**${state.stopReason ? ` (${state.stopReason})` : ''}`);
  const summary = trace?.summary || { calls: 0, allowed: 0, denied: 0, byTool: {}, denials: [] };
  lines.push(`- guard calls: ${summary.calls} (allowed ${summary.allowed}, denied ${summary.denied})`);
  if (state.steps.length) {
    lines.push('', '| step | action | ok | guard calls | denied | tools |');
    lines.push('|---|---|---|---|---|---|');
    for (const step of state.steps) {
      const gt = step.guardTrace || { calls: 0, denied: 0, tools: [] };
      lines.push(`| ${step.index} | ${step.action} | ${step.ok ? 'Y' : 'N'} | ${gt.calls} | ${gt.denied} | ${(gt.tools || []).join(', ') || '—'} |`);
    }
  }
  const events = trace?.events || [];
  if (!events.length) {
    lines.push('', '（无 Guard MCP 审计轨迹）');
    return `${lines.join('\n')}\n`;
  }
  lines.push('', '| time | step | tool | decision | detail |');
  lines.push('|---|---|---|---|---|');
  for (const ev of events) {
    const detail = String(ev.reason || ev.argsSummary || '').replace(/\|/g, '\\|').slice(0, 120);
    lines.push(`| ${ev.timestamp || '—'} | ${ev.step ?? '—'} | ${ev.tool || '—'} | ${ev.decision || '—'} | ${detail} |`);
  }
  return `${lines.join('\n')}\n`;
}
