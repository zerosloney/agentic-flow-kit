import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSync } from '../../install/atomic.mjs';
import { loadDispatchConfig, resolveNodeDispatchMeta } from '../../workflow/agent-executor.mjs';
import { buildScheduleAdvice } from '../../workflow/scheduling-policy.mjs';

export async function scheduleCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;
  const rawFile = positionalAfterSub[0] || args.file;
  if (!rawFile) {
    const err = new Error(t('workflow.scheduleMissingFile'));
    err.code = 'BAD_ARGS';
    throw err;
  }
  let file = path.resolve(rawFile);
  if (!fs.existsSync(file)) file = path.resolve(target, rawFile);
  if (!fs.existsSync(file)) {
    const err = new Error(t('error.fileNotFound', { file: rawFile }));
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }
  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (cause) {
    const err = new Error(t('workflow.dagFileInvalidJson', { file, detail: cause.message }));
    err.code = 'INVALID_JSON';
    throw err;
  }
  const objective = args.objective || null;
  if (objective && !['cost', 'latency', 'balanced'].includes(objective)) {
    const err = new Error(t('workflow.scheduleInvalidObjective', { objective }));
    err.code = 'BAD_ARGS';
    throw err;
  }
  const dispatch = loadDispatchConfig(target);
  const report = buildScheduleAdvice(spec, dispatch, {
    objective,
    resolveDispatchMeta: (node, config) => resolveNodeDispatchMeta(node, config),
  });
  if (args.out) {
    const abs = path.resolve(target, args.out);
    const rel = path.relative(target, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      const err = new Error(`output path escapes target workspace: ${args.out}`);
      err.code = 'INVALID_PATH';
      throw err;
    }
    writeAtomicSync(abs, `${JSON.stringify(report, null, 2)}\n`);
  }
  if (isJson) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(t('workflow.scheduleTitle', {
      objective: report.objective,
      tokens: report.estimatedTokens,
      cost: report.estimatedCostUsd,
      criticalPath: report.estimatedCriticalPathMs,
    }));
    for (const node of report.nodes) console.log(`• ${node.id}: ${node.tier} (${node.reason}) ~${node.estimatedTokens} tokens / $${node.estimatedCostUsd}`);
  }
  return 0;
}
