import fs from 'node:fs';
import path from 'node:path';
import { flag } from '../../cli/args.mjs';
import { resolveHost } from '../../hosts/registry.mjs';
import {
  listWorkflowRuns,
  readWorkflowRun,
  readWorkflowEvents,
  verifyWorkflowEventChain,
  replayWorkflowEvents,
  hashWorkflowText,
  WORKFLOW_RUN_STATUS,
} from '../../workflow/run-journal.mjs';
import { HostRunAdapter, PortableDagRunAdapter } from '../../workflow/host-run-adapter.mjs';

function badArgs(t, key, extra = {}) {
  const err = new Error(t(key, extra));
  err.code = 'BAD_ARGS';
  return err;
}

function fileHash(target, rel) {
  if (!rel) return null;
  const abs = path.resolve(target, rel);
  if (!fs.existsSync(abs)) return null;
  return hashWorkflowText(fs.readFileSync(abs, 'utf8'));
}

function printRun(run, isJson) {
  if (isJson) {
    console.log(JSON.stringify(run, null, 2));
    return;
  }
  console.log(`${run.runId} | ${run.status} | ${run.host || '-'} | ${run.backend} | ${run.workflow}`);
  if (run.nativeRunId) console.log(`native run: ${run.nativeRunId}`);
  if (run.scriptPath) console.log(`script: ${run.scriptPath}`);
  const nodes = Object.values(run.nodes || {});
  if (nodes.length) console.log(`nodes: ${nodes.filter((n) => n.status === 'COMPLETED').length}/${nodes.length} completed`);
  if (run.artifacts?.length) console.log(`artifacts: ${run.artifacts.map((a) => a.path).join(', ')}`);
}

export async function journalCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;
  const action = String(positionalAfterSub[0] || 'list').toLowerCase();
  const adapter = new HostRunAdapter();

  if (action === 'list') {
    const runs = listWorkflowRuns(target, { limit: args.limit });
    if (isJson) console.log(JSON.stringify(runs, null, 2));
    else if (!runs.length) console.log(t('workflow.journalEmpty'));
    else for (const run of runs) printRun(run, false);
    return 0;
  }

  if (action === 'status') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    printRun(readWorkflowRun(target, args.run), isJson);
    return 0;
  }

  if (action === 'events') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    const events = readWorkflowEvents(target, args.run);
    if (isJson) console.log(JSON.stringify(events, null, 2));
    else for (const event of events) console.log(`${event.seq}\t${event.at}\t${event.type}\t${event.hash.slice(0, 12)}`);
    return 0;
  }

  if (action === 'verify') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    const result = verifyWorkflowEventChain(target, args.run);
    if (isJson) console.log(JSON.stringify(result, null, 2));
    else console.log(t('workflow.journalVerified', { runId: args.run, count: result.count, ok: result.ok }));
    return result.ok ? 0 : 1;
  }

  if (action === 'replay') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    const result = replayWorkflowEvents(target, args.run);
    if (isJson) console.log(JSON.stringify(result, null, 2));
    else console.log(t('workflow.journalReplayed', { runId: args.run, count: result.events.length, status: result.state.status || 'UNKNOWN' }));
    return 0;
  }

  if (action === 'record') {
    if (!args.host) throw badArgs(t, 'workflow.journalRecordMissingHost');
    if (!args['native-run']) throw badArgs(t, 'workflow.journalRecordMissingNativeRun');
    if (!args.workflow) throw badArgs(t, 'workflow.journalRecordMissingWorkflow');
    const host = resolveHost(args.host).name;
    const state = String(args.state || WORKFLOW_RUN_STATUS.RUNNING).toUpperCase();
    const run = await adapter.record(target, {
      runId: args.run || undefined,
      host,
      backend: args.backend || 'native-record',
      nativeRunId: String(args['native-run']),
      workflow: String(args.workflow),
      scriptPath: args.script || null,
      irPath: args.ir || null,
      scriptHash: fileHash(target, args.script),
      irHash: fileHash(target, args.ir),
      status: state,
    });
    if (isJson) console.log(JSON.stringify(run, null, 2));
    else console.log(t('workflow.journalRecorded', { runId: run.runId, host: run.host }));
    return 0;
  }

  if (action === 'artifact') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    if (!args.path) throw badArgs(t, 'workflow.journalArtifactMissingPath');
    const run = await adapter.artifact(target, args.run, { path: args.path, type: args.type || 'file', required: flag(args, 'strict') });
    if (isJson) console.log(JSON.stringify(run, null, 2));
    else console.log(t('workflow.journalArtifactRecorded', { runId: run.runId, path: args.path }));
    return 0;
  }

  if (action === 'evidence') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    if (!args.node) throw badArgs(t, 'workflow.journalEvidenceMissingNode');
    const run = await adapter.evidence(target, args.run, {
      nodeId: args.node,
      type: args.type || 'custom',
      path: args.path,
      command: args.command,
      exitCode: args['exit-code'],
      producer: args.producer,
    });
    if (isJson) console.log(JSON.stringify(run, null, 2));
    else console.log(t('workflow.journalEvidenceRecorded', { runId: run.runId, nodeId: args.node, type: args.type || 'custom' }));
    return 0;
  }

  if (action === 'sync-dag') {
    if (!args.run) throw badArgs(t, 'workflow.journalMissingRun');
    const host = args.host ? resolveHost(args.host).name : 'portable';
    const run = await new PortableDagRunAdapter({ host }).import(target, args.run);
    if (isJson) console.log(JSON.stringify(run, null, 2));
    else console.log(t('workflow.journalSynced', { runId: run.runId, dagRunId: args.run }));
    return 0;
  }

  throw badArgs(t, 'error.workflowUsage', { subcommand: `journal ${action}` });
}
