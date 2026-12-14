import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { createGuardGateway } from '../governance/guard-mcp.mjs';
import {
  collectRunGuardTrace,
  listRuntimeStates,
  readRuntimeState,
  renderRuntimeReport,
  renderRuntimeTrace,
  runHybridRuntime,
} from '../runtime/hybrid-runtime.mjs';
import { loadVerifyPlan } from '../runtime/verify-plan.mjs';
import { computeRuntimeStats, renderRuntimeStats } from '../runtime/runtime-stats.mjs';

function bad(message) {
  const err = new Error(message);
  err.code = 'BAD_ARGS';
  throw err;
}

function num(value) {
  if (value == null || value === true) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function usage(t) {
  return t('runtime.usage');
}

export async function runtimeCommand({ args, t }) {
  const sub = String(args._[1] || 'help').toLowerCase();
  const target = resolveTarget(args);
  if (flag(args, 'help') || sub === 'help') {
    console.log(usage(t).trim());
    return 0;
  }

  if (sub === 'run') {
    const runId = typeof args.run === 'string' ? args.run : null;
    const existing = runId ? readRuntimeState(target, runId) : null;
    if (runId && !existing) throw bad(t('runtime.runNotFound', { run: runId }));
    const goal = args.goal && args.goal !== true
      ? String(args.goal)
      : existing?.goal;
    if (!goal) throw bad(t('runtime.goalRequired'));
    const executorSpec = args.executor && args.executor !== true
      ? String(args.executor)
      : (existing?.executor || 'claude');
    const cliCommands = Array.isArray(args.verifications) && args.verifications.length
      ? args.verifications.map((c) => String(c))
      : (args.verification && args.verification !== true ? [String(args.verification)] : []);
    const planFile = args['verify-plan'] && args['verify-plan'] !== true ? String(args['verify-plan']) : null;
    let verificationPlan;
    if (planFile) {
      try {
        const loaded = loadVerifyPlan(target, planFile);
        const extra = cliCommands.filter((c) => !loaded.commands.includes(c));
        verificationPlan = { commands: [...loaded.commands, ...extra], impact: loaded.impact };
      } catch (err) {
        throw bad(t('runtime.verifyPlan', { error: err.message }));
      }
    } else if (cliCommands.length) {
      verificationPlan = { commands: cliCommands, impact: existing?.verificationPlan?.impact || null };
    }
    const guardRole = String(args['guard-role'] || existing?.guard?.role || 'coder');
    const useGuard = flag(args, 'guard') || Boolean(existing?.guard?.role);
    if (useGuard && !/^[a-z0-9][a-z0-9-]*$/.test(guardRole)) {
      throw bad(t('runtime.guardRole', { value: guardRole }));
    }
    const codeIndexMode = String(args['code-index'] || 'auto').toLowerCase();
    if (!['auto', 'off'].includes(codeIndexMode)) {
      throw bad(t('runtime.codeIndexMode', { value: codeIndexMode }));
    }
    let guardMaxCalls = existing?.guard?.maxCalls ?? null;
    if (args['guard-max-calls'] != null && args['guard-max-calls'] !== true) {
      const n = Number(args['guard-max-calls']);
      if (!Number.isInteger(n) || n < 0) {
        throw bad(t('runtime.guardQuota', { value: args['guard-max-calls'] }));
      }
      guardMaxCalls = n;
    }
    const toolGateway = useGuard
      ? createGuardGateway({
        target,
        role: guardRole,
        ...(guardMaxCalls != null ? { quota: { maxCalls: guardMaxCalls, used: existing?.guard?.calls || 0 } } : {}),
      })
      : null;
    const state = await runHybridRuntime({
      target,
      goal,
      executorSpec,
      verificationCommands: cliCommands.length ? cliCommands : null,
      verificationPlan,
      runId,
      resume: Boolean(existing),
      maxSteps: num(args['max-steps']) ?? 6,
      maxCostUsd: num(args['max-cost']),
      maxTokens: num(args['max-tokens']),
      maxDurationMs: num(args['max-duration-ms']),
      timeoutMs: num(args['timeout-ms']) ?? 120000,
      toolGateway,
      codeIndex: codeIndexMode !== 'off',
    });
    if (flag(args, 'json')) console.log(JSON.stringify(state, null, 2));
    else {
      process.stdout.write(renderRuntimeReport(state));
      console.log(`state: ${state.statePath}`);
    }
    return state.status === 'done' ? 0 : 1;
  }

  if (sub === 'status') {
    const runId = typeof args.run === 'string' ? args.run : null;
    if (!runId) throw bad(t('runtime.runRequired', { sub: 'status' }));
    const state = readRuntimeState(target, runId);
    if (!state) throw bad(t('runtime.runNotFound', { run: runId }));
    if (flag(args, 'json')) console.log(JSON.stringify(state, null, 2));
    else process.stdout.write(renderRuntimeReport(state));
    return 0;
  }

  if (sub === 'trace') {
    const runId = typeof args.run === 'string' ? args.run : null;
    if (!runId) throw bad(t('runtime.runRequired', { sub: 'trace' }));
    const state = readRuntimeState(target, runId);
    if (!state) throw bad(t('runtime.runNotFound', { run: runId }));
    const trace = collectRunGuardTrace(target, runId);
    if (flag(args, 'json')) {
      console.log(JSON.stringify({
        runId: state.runId,
        status: state.status,
        stopReason: state.stopReason || null,
        goal: state.goal,
        executor: state.executor,
        guard: state.guard || null,
        steps: state.steps,
        trace,
      }, null, 2));
    } else {
      process.stdout.write(renderRuntimeTrace(state, trace));
    }
    return 0;
  }

  if (sub === 'list') {
    const states = listRuntimeStates(target);
    if (flag(args, 'stats')) {
      const stats = computeRuntimeStats(states);
      if (flag(args, 'json')) console.log(JSON.stringify(stats, null, 2));
      else process.stdout.write(renderRuntimeStats(stats));
      return 0;
    }
    if (flag(args, 'json')) {
      console.log(JSON.stringify(states, null, 2));
    } else if (!states.length) {
      console.log(t('runtime.noRuns'));
    } else {
      for (const state of states) {
        console.log(`${state.runId}\t${state.status}\t${state.steps.length} steps\t${state.goal}`);
      }
    }
    return 0;
  }

  throw bad(t('runtime.unknownSubcommand', { sub }));
}
