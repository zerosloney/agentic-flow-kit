import path from 'node:path';
import { importNativeRun, readNativeRunFile } from '../../workflow/native-bridge.mjs';

function badArgs(t, key) {
  const err = new Error(t(key));
  err.code = 'BAD_ARGS';
  return err;
}

export async function bridgeCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;
  const action = String(positionalAfterSub[0] || 'import').toLowerCase();
  if (action !== 'import') throw badArgs(t, 'error.workflowUsage');
  const rawFile = positionalAfterSub[1] || args.file;
  if (!rawFile) throw badArgs(t, 'workflow.bridgeMissingFile');
  if (!args.host) throw badArgs(t, 'workflow.bridgeMissingHost');

  const file = path.resolve(target, rawFile);
  const snapshot = readNativeRunFile(file);
  const run = await importNativeRun(target, args.host, snapshot, { runId: args.run || null });
  if (isJson) console.log(JSON.stringify(run, null, 2));
  else console.log(t('workflow.bridgeImported', { host: run.host, nativeRunId: run.nativeRunId, runId: run.runId, status: run.status }));
  return 0;
}
