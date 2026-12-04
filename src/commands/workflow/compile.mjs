import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../../cli/args.mjs';
import { writeAtomicSync } from '../../install/atomic.mjs';
import { hostWorkflowInfo, resolveHost } from '../../hosts/registry.mjs';
import { validateWorkflow, workflowFeatures } from '../../workflow/ir.mjs';
import { compileWorkflow } from '../../workflow/compilers/index.mjs';
import { buildWorkflowCapabilityMatrix } from '../../workflow/capability-matrix.mjs';

function usageError(t, key, extra = {}) {
  const err = new Error(t(key, extra));
  err.code = 'BAD_ARGS';
  return err;
}

function defaultOutput(target, host, spec, format) {
  const rawName = String(spec.name || 'workflow').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'workflow';
  const ext = format === 'dwf.ts' ? '.dwf.ts' : format === 'json' ? '.json' : '.js';
  return path.join(target, resolveHost(host).dir, 'workflows', `${rawName}${ext}`);
}

function writeReport(target, rawPath, report) {
  if (!rawPath) return;
  const abs = path.resolve(target, rawPath);
  const rel = path.relative(target, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    const err = new Error(`report path escapes target workspace: ${rawPath}`);
    err.code = 'INVALID_PATH';
    throw err;
  }
  writeAtomicSync(abs, `${JSON.stringify(report, null, 2)}\n`);
}

export async function compileCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;
  const rawFile = positionalAfterSub[0] || args.file;
  if (!rawFile) throw usageError(t, 'workflow.compileMissingFile');
  if (!args.host) throw usageError(t, 'workflow.compileMissingHost');

  const host = String(args.host).trim().toLowerCase();
  const hostInfo = hostWorkflowInfo(host);
  if (hostInfo.mode !== 'native-script') throw usageError(t, 'workflow.compileUnsupportedHost', { host });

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
  spec = validateWorkflow(spec);

  const inputRel = path.relative(target, inputAbs).split(path.sep).join('/');
  const outputAbs = args.out ? path.resolve(target, args.out) : defaultOutput(target, host, spec, hostInfo.format);
  const relFromTarget = path.relative(target, outputAbs);
  if (relFromTarget.startsWith('..') || path.isAbsolute(relFromTarget)) {
    const err = new Error(`output path escapes target workspace: ${args.out || relFromTarget}`);
    err.code = 'INVALID_PATH';
    throw err;
  }
  const outputRel = relFromTarget.split(path.sep).join('/');
  const dryRun = flag(args, 'dry-run');
  const force = flag(args, 'force');
  const features = workflowFeatures(spec);
  const capabilityMatrix = buildWorkflowCapabilityMatrix(spec, flag(args, 'all-hosts') ? null : [host]);
  const selectedCapability = capabilityMatrix.find((item) => item.host === host) || capabilityMatrix[0];
  const missing = selectedCapability.missingFeatures;
  const degradation = {
    required: missing,
    fallback: missing.length ? 'portable-dag' : null,
    command: missing.length ? `flow-kit workflow dag run ${inputRel} --isolate --self-heal` : null,
  };

  if (missing.length) {
    const report = {
      ok: false,
      dryRun,
      host,
      input: inputRel,
      output: outputRel,
      bytes: 0,
      features,
      capabilityMatrix,
      degradation,
      error: `missing features: ${missing.join(', ')}`,
    };
    writeReport(target, args.report, report);
    if (isJson) console.log(JSON.stringify(report, null, 2));
    else console.error(t('workflow.compileDegraded', { host, missing: missing.join(', '), command: degradation.command }));
    return 1;
  }

  const content = compileWorkflow(host, spec);
  if (!dryRun && fs.existsSync(outputAbs) && !force) {
    const err = new Error(t('workflow.compileFileExists', { file: outputRel }));
    err.code = 'FILE_EXISTS';
    throw err;
  }
  if (!dryRun) writeAtomicSync(outputAbs, content);

  const report = {
    ok: true,
    dryRun,
    host,
    input: inputRel,
    output: outputRel,
    bytes: Buffer.byteLength(content),
    features,
    capabilityMatrix,
    degradation,
    ...(dryRun ? { content } : {}),
  };
  writeReport(target, args.report, report);

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
  } else if (dryRun) {
    console.log(t('workflow.compileDryRun', { host, file: outputRel, bytes: Buffer.byteLength(content) }));
    console.log(content);
  } else {
    console.log(t('workflow.compileCreated', { host, file: outputRel }));
  }
  return 0;
}
