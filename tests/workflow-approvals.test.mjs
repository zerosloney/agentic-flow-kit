import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DagEngine } from '../src/workflow/dag-engine.mjs';
import { listPendingApprovals, getApprovalPacket, decideApproval } from '../src/workflow/approval-workbench.mjs';
import { readWorkflowEvents } from '../src/workflow/run-journal.mjs';
import { makeTmp } from './helpers/tmp.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function definition() {
  return {
    name: 'approval-flow',
    version: 1,
    nodes: [
      {
        id: 'gate',
        role: 'governor',
        title: 'Approve release',
        action: 'human-approval',
        approval: { prompt: 'Approve release?', requiredApprover: 'lead' },
        dependsOn: [],
      },
    ],
  };
}

async function suspendedRun(dir, runId) {
  const engine = new DagEngine({ target: dir, dag: definition(), runId });
  const result = await engine.run();
  assert.equal(result.status, 'SUSPENDED');
  return engine;
}

test('approval workbench lists and shows pending approval packets', async () => {
  const dir = makeTmp('flow-kit-approvals-');
  await suspendedRun(dir, 'dag-approval-1');
  const pending = listPendingApprovals(dir);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].nodeId, 'gate');
  assert.equal(pending[0].requiredApprover, 'lead');
  const packet = getApprovalPacket(dir, 'dag-approval-1', 'gate');
  assert.equal(packet.prompt, 'Approve release?');
});

test('approval workbench approves, resumes and writes an audit event', async () => {
  const dir = makeTmp('flow-kit-approvals-');
  await suspendedRun(dir, 'dag-approval-2');
  const result = await decideApproval(dir, 'dag-approval-2', 'gate', {
    decision: 'approve',
    approver: 'lead',
    comment: 'LGTM',
    resume: true,
  });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.journalRunId, 'dag-approval-2');
  const events = readWorkflowEvents(dir, result.journalRunId);
  assert.ok(events.some((event) => event.type === 'approval-decision' && event.data.approver === 'lead'));
});

test('approval workbench rejects and terminates the DAG', async () => {
  const dir = makeTmp('flow-kit-approvals-');
  await suspendedRun(dir, 'dag-approval-3');
  const result = await decideApproval(dir, 'dag-approval-3', 'gate', {
    decision: 'reject',
    approver: 'lead',
    comment: 'Needs changes',
  });
  assert.equal(result.status, 'REJECTED');
});

test('workflow approvals CLI lists and approves a pending node', async () => {
  const dir = makeTmp('flow-kit-approvals-cli-');
  await suspendedRun(dir, 'dag-approval-cli-1');
  const listed = spawnSync(process.execPath, [BIN, 'workflow', 'approvals', 'list', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(JSON.parse(listed.stdout)[0].nodeId, 'gate');

  const approved = spawnSync(process.execPath, [BIN, 'workflow', 'approvals', 'approve', '--run', 'dag-approval-cli-1', '--node', 'gate', '--approver', 'lead', '--resume', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).status, 'COMPLETED');
});
