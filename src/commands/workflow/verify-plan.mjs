import path from 'node:path';
import { writeAtomicSync } from '../../install/atomic.mjs';
import { planVerification } from '../../workflow/verification-planner.mjs';

export async function verifyPlanCommand(ctx) {
  const { args, t, target, isJson } = ctx;
  const report = planVerification(target, {
    base: args.base || null,
    staged: Boolean(args.staged),
    files: args.files || null,
    level: args.level || null,
    fallbackCommand: args.fallback === undefined ? undefined : args.fallback,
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
  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log(t('workflow.verifyPlanTitle', { risk: report.riskLevel, confidence: report.confidence }));
  for (const step of report.plan) console.log(`• ${step.name}${step.required ? ' [required]' : ''}: ${step.command}`);
  for (const item of report.skipped) console.log(`- ${item.name}: ${item.reason}`);
  return 0;
}
