import fs from 'node:fs';
import path from 'node:path';
import { writeAtomicSync } from '../../install/atomic.mjs';
import { runWorkflowConformance } from '../../workflow/conformance.mjs';

function usageError(t, key) {
  const err = new Error(t(key));
  err.code = 'BAD_ARGS';
  return err;
}

export async function conformanceCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;
  const rawFile = positionalAfterSub[0] || args.file;
  if (!rawFile) throw usageError(t, 'workflow.conformanceMissingFile');

  let inputAbs = path.resolve(rawFile);
  if (!fs.existsSync(inputAbs)) inputAbs = path.resolve(target, rawFile);
  if (!fs.existsSync(inputAbs)) {
    const err = new Error(t('error.fileNotFound', { file: rawFile }));
    err.code = 'FILE_NOT_FOUND';
    throw err;
  }

  let spec;
  try {
    spec = JSON.parse(fs.readFileSync(inputAbs, 'utf8'));
  } catch (cause) {
    const err = new Error(t('workflow.dagFileInvalidJson', { file: inputAbs, detail: cause.message }));
    err.code = 'INVALID_JSON';
    throw err;
  }

  let fixtures = {};
  if (args.fixtures) {
    const fixtureAbs = path.resolve(target, args.fixtures);
    if (!fs.existsSync(fixtureAbs)) {
      const err = new Error(t('error.fileNotFound', { file: args.fixtures }));
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }
    try {
      fixtures = JSON.parse(fs.readFileSync(fixtureAbs, 'utf8'));
    } catch (cause) {
      const err = new Error(t('workflow.dagFileInvalidJson', { file: fixtureAbs, detail: cause.message }));
      err.code = 'INVALID_JSON';
      throw err;
    }
  }

  const hosts = args.hosts
    ? String(args.hosts).split(',').map((item) => item.trim()).filter(Boolean)
    : null;
  const report = await runWorkflowConformance(spec, { hosts, fixtures });

  if (args.out) {
    const outAbs = path.resolve(target, args.out);
    const rel = path.relative(target, outAbs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      const err = new Error(`output path escapes target workspace: ${args.out}`);
      err.code = 'INVALID_PATH';
      throw err;
    }
    writeAtomicSync(outAbs, `${JSON.stringify(report, null, 2)}\n`);
  }

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(t('workflow.conformanceTitle', { workflow: report.workflow }));
    for (const item of report.hosts) {
      const missing = item.matrix.missingFeatures.length ? ` missing=${item.matrix.missingFeatures.join(',')}` : '';
      console.log(`${item.host}: ${item.status}${missing}${item.error ? ` — ${item.error}` : ''}`);
    }
    console.log(t('workflow.conformanceSummary', {
      passed: report.summary.passed,
      failed: report.summary.failed,
      unsupported: report.summary.unsupported,
    }));
  }
  return report.ok ? 0 : 1;
}
