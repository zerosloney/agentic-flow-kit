import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { flag } from '../../cli/args.mjs';
import { RUNTIME_SCRIPTS } from '../../install/runtime-paths.mjs';
import { runScript, loadPipelineRuns } from './shared.mjs';

export async function stepCommand(ctx) {
  const { args, subcommand, positionalAfterSub, target, isJson } = ctx;

  const pipelineScript = fs.existsSync(path.join(target, '.agents', 'scripts', 'pipeline-run.mjs'))
    ? path.join(target, '.agents', 'scripts', 'pipeline-run.mjs')
    : path.join(RUNTIME_SCRIPTS, 'pipeline-run.mjs');
  if (!fs.existsSync(pipelineScript)) {
    const err = new Error(`workflow script not found: ${pipelineScript}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }

  const passArgs = ['next'];
  if (subcommand === 'step' || flag(args, 'step')) {
    passArgs.push('--step');
  }
  const runId = args.run || (positionalAfterSub.length > 0 ? positionalAfterSub[0] : null);
  if (runId) passArgs.push('--run', String(runId));
  if (args.triage) passArgs.push('--triage', String(args.triage));
  if (args.delegated) passArgs.push('--delegated', String(args.delegated));
  if (args.files) passArgs.push('--files', String(args.files));
  if (args.parallel) passArgs.push('--parallel', String(args.parallel));
  if (args.retry !== undefined && args.retry !== null && args.retry !== '') {
    passArgs.push('--retry', String(args.retry));
  }
  if (args.gate) passArgs.push('--gate', String(args.gate));
  if (flag(args, 'done')) passArgs.push('--done');
  if (flag(args, 'interactive-gate')) passArgs.push('--interactive-gate');
  if (args['review-downgrade']) passArgs.push('--review-downgrade', String(args['review-downgrade']));
  if (flag(args, 'dual-review')) passArgs.push('--dual-review');
  if (flag(args, 'heterogeneous')) passArgs.push('--heterogeneous');

  const res = runScript({ scriptFile: pipelineScript, target, args: passArgs, isJson });
  if (isJson) {
    console.log(JSON.stringify({
      ok: res.status === 0,
      exitCode: res.status ?? 0,
      command: subcommand,
      output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
    }, null, 2));
    return res.status === 0 ? 0 : 1;
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status ?? 0;
}

export async function startCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;

  const pipelineScript = fs.existsSync(path.join(target, '.agents', 'scripts', 'pipeline-run.mjs'))
    ? path.join(target, '.agents', 'scripts', 'pipeline-run.mjs')
    : path.join(RUNTIME_SCRIPTS, 'pipeline-run.mjs');
  if (!fs.existsSync(pipelineScript)) {
    const err = new Error(`workflow script not found: ${pipelineScript}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }

  const req = args.req || args.requirement || (positionalAfterSub.length > 0 ? positionalAfterSub.join(' ') : '');
  if (!req || !req.trim()) {
    const err = new Error(t('error.pipelineStartMissingRequirement'));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const passArgs = ['start', req.trim()];
  if (args.hint) passArgs.push('--hint', String(args.hint));
  if (flag(args, 'step')) passArgs.push('--step');
  if (flag(args, 'force-queue')) passArgs.push('--force-queue');

  const res = runScript({ scriptFile: pipelineScript, target, args: passArgs, isJson });
  if (isJson) {
    console.log(JSON.stringify({
      ok: res.status === 0,
      exitCode: res.status ?? 0,
      command: 'start',
      output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
    }, null, 2));
    return res.status === 0 ? 0 : 1;
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status ?? 0;
}

export async function abortCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;

  const pipelineScript = fs.existsSync(path.join(target, '.agents', 'scripts', 'pipeline-run.mjs'))
    ? path.join(target, '.agents', 'scripts', 'pipeline-run.mjs')
    : path.join(RUNTIME_SCRIPTS, 'pipeline-run.mjs');
  if (!fs.existsSync(pipelineScript)) {
    const err = new Error(`workflow script not found: ${pipelineScript}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }

  const runId = args.run || (positionalAfterSub.length > 0 ? positionalAfterSub[0] : null);
  if (!runId) {
    const err = new Error(t('error.pipelineAbortMissingRun'));
    err.code = 'BAD_ARGS';
    throw err;
  }

  const passArgs = ['abort', '--run', String(runId)];
  if (args.to) passArgs.push('--to', String(args.to));
  if (args.delegated) passArgs.push('--delegated', String(args.delegated));

  const res = runScript({ scriptFile: pipelineScript, target, args: passArgs, isJson });
  if (isJson) {
    console.log(JSON.stringify({
      ok: res.status === 0,
      exitCode: res.status ?? 0,
      command: 'abort',
      output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
    }, null, 2));
    return res.status === 0 ? 0 : 1;
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  return res.status ?? 0;
}

export async function watchdogCommand(ctx) {
  const { args, t, isEn, isStrict, positionalAfterSub, target, isJson } = ctx;

  const wdScriptFile = path.join(RUNTIME_SCRIPTS, 'board-watchdog.mjs');
  if (!fs.existsSync(wdScriptFile)) {
    const err = new Error(`workflow script not found: ${wdScriptFile}`);
    err.code = 'UNKNOWN_SCRIPT';
    throw err;
  }

  const { inspectWatchdog, executeCircuitBreak } = await import(pathToFileURL(wdScriptFile).href);

  let targetRunId = typeof args['circuit-break'] === 'string' ? args['circuit-break'] : (typeof args['break'] === 'string' ? args['break'] : null);
  if (!targetRunId && (flag(args, 'circuit-break') || flag(args, 'break')) && positionalAfterSub.length > 0) {
    targetRunId = positionalAfterSub[0];
  }

  if (targetRunId) {
    const reason = args.reason || (isEn ? 'Manual circuit break via flow-kit watchdog' : '通过 flow-kit watchdog 执行手动紧急熔断');
    const to = args.to || 'cancelled';
    try {
      const result = await executeCircuitBreak(targetRunId, {
        root: target,
        reason,
        to,
        scriptsDir: RUNTIME_SCRIPTS,
      });
      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          action: 'circuit_break',
          result,
        }, null, 2));
        return 0;
      }
      console.log(t('workflow.watchdogCircuitBreakSuccess', { runId: targetRunId, reason }));
      return 0;
    } catch (cbErr) {
      if (isJson) {
        console.log(JSON.stringify({
          ok: false,
          action: 'circuit_break',
          error: cbErr.message,
        }, null, 2));
        return 1;
      }
      console.error(t('error.watchdogCircuitBreakFailed', { error: cbErr.message }));
      return 1;
    }
  }

  const runs = loadPipelineRuns(target);
  const inspection = inspectWatchdog(runs, { root: target, now: Date.now() });

  if (isJson) {
    console.log(JSON.stringify(inspection, null, 2));
    const failStrict = isStrict && inspection.criticalAlerts > 0;
    return failStrict ? 1 : 0;
  }

  console.log(t('workflow.watchdogTitle'));
  const badge = inspection.status === 'ok'
    ? `🟢 ${isEn ? 'Healthy' : '健康'} (Score: ${inspection.summary.healthScore}/100)`
    : inspection.status === 'warning'
      ? `🟡 ${isEn ? 'Warning' : '告警'} (Score: ${inspection.summary.healthScore}/100)`
      : `🔴 ${isEn ? 'Critical' : '致命风险'} (Score: ${inspection.summary.healthScore}/100)`;
  console.log(`  ${isEn ? 'Status' : '状态'}：${badge}`);

  const sum = inspection.summary;
  console.log(isEn
    ? `  Runs: ${sum.totalRuns} total | ${sum.activeRuns} active | ${sum.healthyRuns} healthy | ${sum.stalledRuns} stalled | ${sum.circuitBrokenRuns} circuit-broken`
    : `  流水线统计：总计 ${sum.totalRuns} ｜ 活跃 ${sum.activeRuns} ｜ 健康 ${sum.healthyRuns} ｜ 停滞 ${sum.stalledRuns} ｜ 熔断中断 ${sum.circuitBrokenRuns}`);

  if (inspection.alerts && inspection.alerts.length > 0) {
    console.log(isEn ? `\n  Alerts (${inspection.alerts.length}):` : `\n  异常告警（${inspection.alerts.length}）：`);
    for (const a of inspection.alerts) {
      const sevTag = a.severity === 'critical' ? '[CRITICAL]' : '[WARNING]';
      console.log(`    - ${sevTag} [${a.type}] Run: ${a.runId} (${a.stage}) — ${a.message}`);
      if (a.suggestedAction) {
        console.log(`      ${isEn ? 'Suggested action' : '建议处置'}: ${a.suggestedAction}`);
      }
    }
  } else {
    console.log(isEn
      ? '  No active deadlocks, oscillations, or heartbeat timeouts detected.'
      : '  未发现死循环、震荡或心跳超时等异常情况。');
  }

  if (isStrict && inspection.criticalAlerts > 0) {
    return 1;
  }
  return 0;
}
