import { flag } from '../../cli/args.mjs';
import { listPendingApprovals, getApprovalPacket, decideApproval } from '../../workflow/approval-workbench.mjs';

function badArgs(t, key, extra = {}) {
  const err = new Error(t(key, extra));
  err.code = 'BAD_ARGS';
  return err;
}

export async function approvalsCommand(ctx) {
  const { args, t, positionalAfterSub, target, isJson } = ctx;
  const action = String(positionalAfterSub[0] || 'list').toLowerCase();

  if (action === 'list') {
    const items = listPendingApprovals(target, { limit: args.limit });
    if (isJson) console.log(JSON.stringify(items, null, 2));
    else if (!items.length) console.log(t('workflow.approvalsEmpty'));
    else for (const item of items) console.log(`${item.runId} | ${item.nodeId} | ${item.title} | ${item.requiredApprover || 'any'}`);
    return 0;
  }

  if (action === 'show') {
    if (!args.run) throw badArgs(t, 'workflow.approvalsMissingRun');
    if (!args.node) throw badArgs(t, 'workflow.approvalsMissingNode');
    const packet = getApprovalPacket(target, args.run, args.node);
    if (isJson) console.log(JSON.stringify(packet, null, 2));
    else {
      console.log(`${packet.pipeline} / ${packet.nodeId} — ${packet.title}`);
      console.log(`role: ${packet.role || '-'}`);
      console.log(`approver: ${packet.requiredApprover || 'any'}`);
      if (packet.prompt) console.log(`prompt: ${packet.prompt}`);
      if (packet.dependsOn.length) console.log(`dependsOn: ${packet.dependsOn.join(', ')}`);
    }
    return 0;
  }

  if (action === 'approve' || action === 'reject') {
    if (!args.run) throw badArgs(t, 'workflow.approvalsMissingRun');
    if (!args.node) throw badArgs(t, 'workflow.approvalsMissingNode');
    const result = await decideApproval(target, args.run, args.node, {
      decision: action === 'approve' ? 'approve' : 'reject',
      approver: args.approver || null,
      comment: args.comment || null,
      executor: args.executor || null,
      resume: flag(args, 'resume'),
    });
    if (isJson) console.log(JSON.stringify(result, null, 2));
    else console.log(t(action === 'approve' ? 'workflow.approvalApproved' : 'workflow.approvalRejected', {
      runId: args.run,
      nodeId: args.node,
      journalRunId: result.journalRunId,
    }));
    return 0;
  }

  throw badArgs(t, 'error.workflowUsage', { subcommand: `approvals ${action}` });
}
