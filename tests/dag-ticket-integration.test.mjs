import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DagEngine, RUN_STATUS, NODE_STATUS } from '../src/workflow/dag-engine.mjs';
import { TICKET_STATUS, PERSPECTIVES, TicketRouter } from '../src/workflow/ticket-router.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dag-ticket-integ-'));
}

test('DagEngine + Ticket: full pipeline execution produces tickets with distilled context', async () => {
  const tmp = makeTmpDir();
  try {
    const dagDef = {
      name: 'ticket-flow-test',
      nodes: [
        {
          id: 'architect-node',
          role: 'architect',
          title: 'Design Spec',
        },
        {
          id: 'coder-node',
          role: 'coder',
          title: 'Implement Feature',
          dependsOn: ['architect-node'],
        },
        {
          id: 'tester-node',
          role: 'tester',
          title: 'Test Verification',
          dependsOn: ['coder-node'],
        },
        {
          id: 'reviewer-node',
          role: 'reviewer',
          title: 'Code Review',
          dependsOn: ['coder-node', 'tester-node'],
          model: 'claude-3-5-sonnet',
        },
      ],
    };

    const contracts = {
      roles: {
        architect: { allowedDownstream: ['coder'], writablePaths: ['docs/**', 'architecture/**'] },
        coder: { allowedDownstream: ['tester', 'reviewer'], writablePaths: ['src/**'] },
        tester: { allowedDownstream: ['reviewer'], writablePaths: ['tests/**'] },
        reviewer: { allowedDownstream: ['governor'], writablePaths: ['docs/**', '.agents/reviews/**'] },
      },
      enforceHeterogeneousReview: false,
    };

    const capturedTickets = [];

    const customExecutor = async (node, context) => {
      capturedTickets.push(context.ticket);

      if (node.id === 'architect-node') {
        fs.mkdirSync(path.join(tmp, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'docs/arch.md'), '# Architecture Blueprint\n');
        return {
          ok: true,
          summary: 'Created architecture blueprint',
          artifacts: ['docs/arch.md'],
          touchedFiles: ['docs/arch.md'],
        };
      }

      if (node.id === 'coder-node') {
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src/invoice.js'), 'export function calculateInvoice(items) { return items.reduce((a, b) => a + b, 0); }\n');
        return {
          ok: true,
          summary: 'Implemented calculateInvoice function',
          artifacts: ['src/invoice.js'],
          touchedFiles: ['src/invoice.js'],
          diff: 'export function calculateInvoice(items) { return items.reduce((a, b) => a + b, 0); }\n+const cp = require("child_process");',
        };
      }

      if (node.id === 'tester-node') {
        // 验证收到的工单包含 tester 专属视差
        assert.equal(context.ticket.distilledContext.perspective, PERSPECTIVES.TESTER_FOCUS);
        assert.ok(context.ticket.distilledContext.apiSignatures.some((sig) => sig.includes('calculateInvoice')));
        return {
          ok: true,
          summary: 'All 8 unit tests passed',
          evidence: { testsPassed: true, total: 8, failed: 0 },
        };
      }

      if (node.id === 'reviewer-node') {
        // 验证收到的工单包含 reviewer 专属视差与高危调用检测
        assert.equal(context.ticket.distilledContext.perspective, PERSPECTIVES.REVIEWER_FOCUS);
        assert.ok(context.ticket.distilledContext.focusedDiff.sensitiveCallsDetected.some((c) => c.includes('child_process')));
        return {
          ok: true,
          summary: 'Review approved with security flag',
        };
      }

      return { ok: true };
    };

    const engine = new DagEngine({
      target: tmp,
      dag: dagDef,
      contracts,
      executor: customExecutor,
    });

    const res = await engine.run();
    if (res.status !== RUN_STATUS.COMPLETED) {
      console.error('HISTORY:', res.history);
    }
    assert.equal(res.status, RUN_STATUS.COMPLETED);

    // 验证所有工单均已落盘且状态为 COMPLETED
    const diskTickets = engine.getRunTickets();
    assert.equal(diskTickets.length, 4);
    for (const tkt of diskTickets) {
      assert.equal(tkt.status, TICKET_STATUS.COMPLETED);
      assert.ok(tkt.deliverables);
    }

    const testerTkt = engine.getTicket('tester-node');
    assert.ok(testerTkt);
    assert.equal(testerTkt.role, 'tester');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DagEngine + Ticket: handles ticket rejection loop and records rejection defects', async () => {
  const tmp = makeTmpDir();
  try {
    const dagDef = {
      name: 'ticket-rejection-test',
      nodes: [
        {
          id: 'coder-node',
          role: 'coder',
          retry: { maxAttempts: 2, backoffMs: 10 },
        },
      ],
    };

    let attemptsCount = 0;

    const customExecutor = async (node, context) => {
      attemptsCount++;
      if (attemptsCount === 1) {
        // 第一轮返回打回
        return {
          rejected: true,
          rejection: {
            rejectedByRole: 'reviewer',
            rejectedByNode: 'reviewer-security',
            reason: 'Missing input validation',
            defectFingerprints: ['MISSING_INPUT_VALIDATION'],
            suggestedRemediation: 'Add schema validation before processing',
          },
        };
      }

      // 第二轮修复后通过
      return {
        ok: true,
        summary: 'Added input validation schema',
        touchedFiles: ['src/validator.js'],
      };
    };

    const engine = new DagEngine({
      target: tmp,
      dag: dagDef,
      executor: customExecutor,
    });

    const res = await engine.run();
    if (res.status !== RUN_STATUS.COMPLETED) {
      console.error('HISTORY:', res.history);
    }
    assert.equal(res.status, RUN_STATUS.COMPLETED);
    assert.equal(attemptsCount, 2);

    const finalTicket = engine.getTicket('coder-node');
    assert.equal(finalTicket.status, TICKET_STATUS.COMPLETED);
    assert.equal(finalTicket.deliverables.summary, 'Added input validation schema');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DagEngine + Ticket: terminal ticket rejection fails node and pipeline when no retries left', async () => {
  const tmp = makeTmpDir();
  try {
    const dagDef = {
      name: 'ticket-fail-test',
      nodes: [
        {
          id: 'coder-node',
          role: 'coder',
          retry: { maxAttempts: 1 },
        },
      ],
    };

    const customExecutor = async (node, context) => {
      return {
        rejected: true,
        rejection: {
          rejectedByRole: 'reviewer',
          reason: 'Unacceptable architecture violation',
          defectFingerprints: ['ARCH_VIOLATION'],
        },
      };
    };

    const engine = new DagEngine({
      target: tmp,
      dag: dagDef,
      executor: customExecutor,
    });

    const res = await engine.run();
    assert.equal(res.status, RUN_STATUS.FAILED);

    const tkt = engine.getTicket('coder-node');
    assert.equal(tkt.status, TICKET_STATUS.REJECTED);
    assert.equal(tkt.rejection.reason, 'Unacceptable architecture violation');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DagEngine + Ticket: secrets in upstream evidence are scrubbed before tickets are persisted', async () => {
  const tmp = makeTmpDir();
  try {
    const dagDef = {
      name: 'ticket-scrub-flow-test',
      nodes: [
        { id: 'coder-broken', role: 'coder', title: 'Broken Deploy' },
        { id: 'coder-fix', role: 'coder', title: 'Fix Deploy', dependsOn: ['coder-broken'] },
      ],
    };
    const secretKey = 'sk-abc123456789012345678901234567890';

    const customExecutor = async (node) => {
      if (node.id === 'coder-broken') {
        return {
          ok: true,
          summary: `Deploy failed using ${secretKey}`,
          evidence: { testsPassed: false, failedCases: [`deploy crashed using ${secretKey}`] },
        };
      }
      return { ok: true, summary: 'Recovered and redeployed' };
    };

    const engine = new DagEngine({
      target: tmp,
      dag: dagDef,
      executor: customExecutor,
    });

    const res = await engine.run();
    assert.equal(res.status, RUN_STATUS.COMPLETED);

    const fixTicket = engine.getTicket('coder-fix');
    assert.ok(fixTicket);
    assert.equal(fixTicket.distilledContext.perspective, PERSPECTIVES.CODER_FOCUS);

    // 从磁盘读回落盘工单：密钥必须已被掩码（engine 产出的 runId/ticketId 也应能过 loadTicket 白名单）
    const persisted = new TicketRouter().loadTicket(tmp, res.runId, fixTicket.ticketId);
    assert.ok(persisted, 'engine-generated runId/ticketId must pass loadTicket whitelist');
    const serialized = JSON.stringify(persisted.distilledContext);
    assert.doesNotMatch(serialized, /sk-abc123456789012345678901234567890/);
    assert.match(serialized, /\*\*\*\*\[REDACTED\]/);
    assert.doesNotMatch(serialized, /deploy crashed using sk-abc/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
