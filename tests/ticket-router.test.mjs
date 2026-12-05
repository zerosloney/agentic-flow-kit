import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  TICKET_STATUS,
  PERSPECTIVES,
  stripAnsi,
  scrubSecrets,
  deepScrubSecrets,
  compactLogs,
  extractApiSignatures,
  detectSensitiveCallsInDiff,
  projectRolePerspective,
  allocateBudgetAndTruncate,
  TicketRouter,
} from '../src/workflow/ticket-router.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-router-test-'));
}

test('stripAnsi: removes ANSI color codes and leaves plain text', () => {
  const colored = '\x1b[32m✔ PASS\x1b[0m test case name \x1b[31mfailed\x1b[0m';
  assert.equal(stripAnsi(colored), '✔ PASS test case name failed');
  assert.equal(stripAnsi(null), '');
});

test('scrubSecrets: masks API keys, GitHub tokens, and private keys', () => {
  const textWithSecrets = [
    'Here is the key: sk-abc123456789012345678901234567890',
    'And github: ghp_123456789012345678901234567890123456',
    'And key block:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const scrubbed = scrubSecrets(textWithSecrets);
  assert.doesNotMatch(scrubbed, /sk-abc123456789012345678901234567890/);
  assert.doesNotMatch(scrubbed, /ghp_123456789012345678901234567890123456/);
  assert.doesNotMatch(scrubbed, /MIIEowIBAAKCAQEA/);
  assert.match(scrubbed, /sk-a\*\*\*\*\[REDACTED\]/);
  assert.match(scrubbed, /ghp_\*\*\*\*\[REDACTED\]/);
  assert.match(scrubbed, /\[REDACTED_PRIVATE_KEY\]/);
});

test('deepScrubSecrets: masks secrets recursively across nested strings, arrays, and objects', () => {
  const secret = 'sk-abcdefghijklmnop1234567890';
  const out = deepScrubSecrets({
    note: `token=${secret}`,
    list: [secret, { nested: secret }],
    count: 3,
    flag: true,
    nil: null,
  });
  assert.equal(JSON.stringify(out).includes(secret), false);
  assert.match(out.note, /REDACTED/);
  assert.match(out.list[0], /REDACTED/);
  assert.match(out.list[1].nested, /REDACTED/);
  assert.equal(out.count, 3);
  assert.equal(out.flag, true);
  assert.equal(out.nil, null);
});

test('compactLogs: collapses thinking blocks, summarizes passing tests, and filters node:internal frames', () => {
  const rawLog = [
    '<thinking>',
    'I should check the file system and decide whether to refactor the pipeline.',
    'Let me inspect line 25 of index.js.',
    '</thinking>',
    '✔ test case 1 (10ms)',
    '✔ test case 2 (11ms)',
    '✔ test case 3 (12ms)',
    '✔ test case 4 (13ms)',
    '✔ test case 5 (14ms)',
    '✔ test case 6 (15ms)',
    'AssertionError [ERR_ASSERTION]: Expected true but got false',
    '    at TestContext.<anonymous> (file:///test/example.test.js:10:5)',
    '    at Test.runInAsyncScope (node:async_hooks:226:14)',
    '    at Test.run (node:internal/test_runner/test:1402:25)',
    '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    '    at UserTest (file:///test/user.js:42:1)',
  ].join('\n');

  const compacted = compactLogs(rawLog);
  assert.match(compacted, /\[Thinking: synthesized intent & plan\]/);
  assert.match(compacted, /\[PASS TESTS SUMMARY: 6 test cases passed successfully\]/);
  assert.match(compacted, /AssertionError \[ERR_ASSERTION\]/);
  assert.match(compacted, /example\.test\.js:10:5/);
  assert.match(compacted, /\[node:internal stack frames collapsed\]/);
  assert.doesNotMatch(compacted, /node:internal\/test_runner/);
  assert.match(compacted, /user\.js:42:1/);
});

test('extractApiSignatures: extracts exported functions and classes from code/diff', () => {
  const code = [
    'export async function authenticateUser(token, options) {',
    '  return true;',
    '}',
    'export class PaymentGateway {',
    '}',
    'export const calculateTax = (amount) => {',
    '  return amount * 0.1;',
    '}',
    'function privateHelper() {}',
  ].join('\n');

  const signatures = extractApiSignatures(code);
  assert.equal(signatures.length, 3);
  assert.ok(signatures.some((s) => s.includes('authenticateUser')));
  assert.ok(signatures.some((s) => s.includes('PaymentGateway')));
  assert.ok(signatures.some((s) => s.includes('calculateTax')));
  assert.ok(!signatures.some((s) => s.includes('privateHelper')));
});

test('detectSensitiveCallsInDiff: finds high-risk system calls in diff lines', () => {
  const diff = [
    '@@ -10,3 +10,6 @@',
    ' const a = 1;',
    '+const cp = require("child_process");',
    '+const result = eval(untrustedInput);',
    '+const safe = "hello";',
  ].join('\n');

  const sensitive = detectSensitiveCallsInDiff(diff);
  assert.equal(sensitive.length, 2);
  assert.ok(sensitive.some((s) => s.includes('child_process')));
  assert.ok(sensitive.some((s) => s.includes('eval')));
});

test('projectRolePerspective: generates tailored context for coder, tester, reviewer, and governor', () => {
  const upstreamTickets = [
    {
      nodeId: 'architect',
      role: 'architect',
      status: 'COMPLETED',
      deliverables: {
        summary: 'Designed auth module with JWT verification.',
        artifacts: [{ path: 'docs/auth-spec.md' }],
        touchedFiles: ['docs/auth-spec.md'],
      },
    },
    {
      nodeId: 'coder-api',
      role: 'coder',
      status: 'COMPLETED',
      deliverables: {
        summary: 'Implemented verifyToken and refreshSession.',
        artifacts: [{ path: 'src/auth/jwt.mjs' }],
        touchedFiles: ['src/auth/jwt.mjs'],
        diff: 'export function verifyToken(token) {}\n+eval(token);',
        evidence: { testsPassed: true },
      },
    },
  ];

  // 1. Coder perspective
  const coderContext = projectRolePerspective('coder', upstreamTickets);
  assert.equal(coderContext.perspective, PERSPECTIVES.CODER_FOCUS);
  assert.ok(coderContext.upstreamSummary.includes('Designed auth module'));
  assert.ok(coderContext.touchedFiles.includes('src/auth/jwt.mjs'));

  // 2. Tester perspective
  const testerContext = projectRolePerspective('tester', upstreamTickets);
  assert.equal(testerContext.perspective, PERSPECTIVES.TESTER_FOCUS);
  assert.ok(testerContext.targetFilesToVerify.includes('src/auth/jwt.mjs'));
  assert.ok(testerContext.apiSignatures.some((s) => s.includes('verifyToken')));

  // 3. Reviewer perspective
  const reviewerContext = projectRolePerspective('reviewer', upstreamTickets);
  assert.equal(reviewerContext.perspective, PERSPECTIVES.REVIEWER_FOCUS);
  assert.ok(reviewerContext.focusedDiff.sensitiveCallsDetected.some((s) => s.includes('eval')));
  assert.equal(reviewerContext.evidenceSummary.testsPassed, true);

  // 4. Governor perspective
  const governorContext = projectRolePerspective('governor', upstreamTickets);
  assert.equal(governorContext.perspective, PERSPECTIVES.GOVERNOR_FOCUS);
  assert.equal(governorContext.governanceAudit.handoffTrace.length, 2);
  assert.equal(governorContext.governanceAudit.totalTouchedFiles, 2);
});

test('allocateBudgetAndTruncate: preserves P0/P1 and compresses P2/P3 when over limit', () => {
  const largeContext = {
    perspective: PERSPECTIVES.CODER_FOCUS,
    upstreamSummary: 'A'.repeat(1000),
    touchedFiles: Array.from({ length: 80 }, (_, i) => `file_${i}.js`),
    focusedDiff: {
      patchSummary: 'B'.repeat(3000),
    },
  };

  const truncated = allocateBudgetAndTruncate(largeContext, 1200);
  assert.equal(truncated.budgetMetrics.truncated, true);
  assert.ok(truncated.upstreamSummary.includes('[Truncated for Token Budget]'));
  assert.ok(truncated.focusedDiff.patchSummary.includes('[Patch diff truncated for Token Budget]'));
  assert.ok(truncated.touchedFiles.some((f) => f.includes('more files')));
});

test('TicketRouter: assembleTicket creates structured ticket with contracts and distilled context', () => {
  const router = new TicketRouter({ tokenBudget: 5000 });
  const node = {
    id: 'test-node-1',
    role: 'tester',
    title: 'Run test suite',
    intent: {
      goal: 'Verify edge cases',
      acceptanceCriteria: ['All tests pass'],
    },
  };
  const contracts = {
    roles: {
      tester: {
        writableScope: ['tests/**'],
        readOnlyScope: ['src/**'],
        allowedDownstream: ['reviewer'],
      },
    },
  };

  const ticket = router.assembleTicket({
    runId: 'run-12345',
    node,
    upstreamTickets: [],
    contracts,
  });

  assert.ok(ticket.ticketId.startsWith('tkt-'));
  assert.equal(ticket.runId, 'run-12345');
  assert.equal(ticket.nodeId, 'test-node-1');
  assert.equal(ticket.role, 'tester');
  assert.equal(ticket.status, TICKET_STATUS.DISPATCHED);
  assert.deepEqual(ticket.contracts.writableScope, ['tests/**']);
  assert.equal(ticket.distilledContext.perspective, PERSPECTIVES.TESTER_FOCUS);
});

test('TicketRouter: rejectTicket updates ticket status with rejection reasons', () => {
  const router = new TicketRouter();
  const ticket = router.assembleTicket({
    runId: 'run-99',
    node: { id: 'coder-node', role: 'coder' },
  });

  const rejected = router.rejectTicket(ticket, {
    rejectedByRole: 'reviewer',
    rejectedByNode: 'reviewer-node',
    reason: 'Code contains security vulnerability',
    defectFingerprints: ['SENSITIVE_EVAL_USAGE', 'NO_TEST_COVERAGE'],
    suggestedRemediation: 'Replace eval with JSON.parse and add unit test',
  });

  assert.equal(rejected.status, TICKET_STATUS.REJECTED);
  assert.equal(rejected.rejection.rejectedByRole, 'reviewer');
  assert.deepEqual(rejected.rejection.defectFingerprints, ['SENSITIVE_EVAL_USAGE', 'NO_TEST_COVERAGE']);
  assert.ok(rejected.rejection.timestamp);
});

test('TicketRouter: saveTicket, loadTicket, and listTicketsForRun persist atomically to disk', () => {
  const tmp = makeTmpDir();
  try {
    const router = new TicketRouter();
    const runId = 'run-persistence-test';

    const tkt1 = router.assembleTicket({
      runId,
      node: { id: 'node-a', role: 'architect' },
    });
    const tkt2 = router.assembleTicket({
      runId,
      node: { id: 'node-b', role: 'coder' },
    });

    assert.equal(router.saveTicket(tmp, runId, tkt1), true);
    assert.equal(router.saveTicket(tmp, runId, tkt2), true);

    const loaded1 = router.loadTicket(tmp, runId, tkt1.ticketId);
    assert.ok(loaded1);
    assert.equal(loaded1.ticketId, tkt1.ticketId);
    assert.equal(loaded1.role, 'architect');

    const allTickets = router.listTicketsForRun(tmp, runId);
    assert.equal(allTickets.length, 2);
    assert.equal(allTickets[0].ticketId, tkt1.ticketId);
    assert.equal(allTickets[1].ticketId, tkt2.ticketId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('TicketRouter: path-building methods reject unsafe runId/ticketId segments', () => {
  const tmp = makeTmpDir();
  try {
    const router = new TicketRouter();
    const runId = 'run-path-guard-test';
    const tkt = router.assembleTicket({
      runId,
      node: { id: 'node-a', role: 'architect' },
    });
    assert.equal(router.saveTicket(tmp, runId, tkt), true);

    assert.throws(() => router.getTicketStorageDir(tmp, '../escape'));
    assert.throws(() => router.getTicketStorageDir(tmp, 'a/b'));

    for (const bad of ['../escape', 'a/b', 'a\\b', '..', '.', 'a..b/traversal', '']) {
      assert.equal(router.loadTicket(tmp, bad, tkt.ticketId), null, `loadTicket must reject runId '${bad}'`);
      assert.equal(router.loadTicket(tmp, runId, bad), null, `loadTicket must reject ticketId '${bad}'`);
      assert.equal(router.saveTicket(tmp, bad, tkt), false, `saveTicket must reject runId '${bad}'`);
      assert.equal(router.saveTicket(tmp, runId, { ticketId: bad }), false, `saveTicket must reject ticketId '${bad}'`);
      assert.deepEqual(router.listTicketsForRun(tmp, bad), [], `listTicketsForRun must reject runId '${bad}'`);
    }

    // 非法输入不得逃逸出存储根目录
    assert.equal(fs.existsSync(path.join(tmp, 'escape')), false);
    const loaded = router.loadTicket(tmp, runId, tkt.ticketId);
    assert.ok(loaded);
    assert.equal(loaded.ticketId, tkt.ticketId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('assembleTicket: scrubs secrets across artifacts, failedCases, and evidence fields', () => {
  const router = new TicketRouter({ tokenBudget: 8000 });
  const secretKey = 'sk-abc123456789012345678901234567890';
  const githubToken = 'ghp_123456789012345678901234567890123456';

  const ticket = router.assembleTicket({
    runId: 'run-scrub-test',
    node: { id: 'coder-fix', role: 'coder' },
    upstreamTickets: [
      {
        nodeId: 'coder-broken',
        role: 'coder',
        status: 'REJECTED',
        deliverables: {
          summary: `Attempt used ${secretKey}`,
          artifacts: [
            { path: 'src/broken.mjs', note: `deploy key ${githubToken}` },
          ],
          evidence: {
            testsPassed: false,
            failedCases: [`AssertionError at deploy with ${secretKey}`],
          },
        },
      },
    ],
  });

  const ctx = ticket.distilledContext;
  assert.equal(ctx.perspective, PERSPECTIVES.CODER_FOCUS);
  assert.doesNotMatch(ctx.upstreamSummary, /sk-abc123456789012345678901234567890/);
  assert.match(ctx.upstreamSummary, /\*\*\*\*\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(ctx.artifacts), /ghp_123456789012345678901234567890123456/);
  assert.match(JSON.stringify(ctx.artifacts), /\*\*\*\*\[REDACTED\]/);
  assert.doesNotMatch(JSON.stringify(ctx.evidenceSummary.failedCases), /sk-abc123456789012345678901234567890/);
  assert.match(JSON.stringify(ctx.evidenceSummary.failedCases), /\*\*\*\*\[REDACTED\]/);
});

test('allocateBudgetAndTruncate: converges oversized artifacts within budget and reports truncated honestly', () => {
  const oversized = {
    perspective: PERSPECTIVES.CODER_FOCUS,
    upstreamSummary: 'Upstream delivered the feature.',
    artifacts: Array.from({ length: 200 }, (_, i) => ({
      path: `src/generated_${i}.mjs`,
      note: 'x'.repeat(800),
    })),
    evidenceSummary: {
      status: 'FAIL',
      failedCases: Array.from({ length: 100 }, (_, i) => `case_${i}: ${'y'.repeat(400)}`),
      notes: 'Fix the failing cases.',
    },
  };

  const result = allocateBudgetAndTruncate(oversized, 8000);
  assert.equal(result.budgetMetrics.truncated, true);
  assert.ok(result.budgetMetrics.currentChars <= result.budgetMetrics.budgetLimit,
    `expected currentChars (${result.budgetMetrics.currentChars}) <= budgetLimit (${result.budgetMetrics.budgetLimit})`);
  assert.equal(result.budgetMetrics.estimatedTokens, Math.ceil(result.budgetMetrics.currentChars / 4));

  // 保底内容不裁到空
  assert.ok(Array.isArray(result.artifacts) && result.artifacts.length >= 1);
  assert.ok(Array.isArray(result.evidenceSummary.failedCases) && result.evidenceSummary.failedCases.length >= 1);

  // 预算内不触发截断
  const small = allocateBudgetAndTruncate({ upstreamSummary: 'tiny', artifacts: [] }, 8000);
  assert.equal(small.budgetMetrics.truncated, false);
  assert.ok(small.budgetMetrics.currentChars <= small.budgetMetrics.budgetLimit);
});

test('H9: allocateBudgetAndTruncate truncates by code points and re-scrubs secrets after truncation', () => {
  const emoji = '😀'.repeat(400); // 400 code points, 1200 UTF-16 units, 1600 bytes
  const input = {
    upstreamSummary: `${emoji} ghp_1234567890abcdefghijklmnopqrstuv`,
    focusedDiff: { patchSummary: 'p'.repeat(2000) },
  };
  const out = allocateBudgetAndTruncate(input, 1200);
  assert.equal(out.budgetMetrics.truncated, true);
  const truncated = out.upstreamSummary;
  // 截断不得产生孤立代理项（代理对被整字保留或整字丢弃）
  for (const ch of truncated) {
    const code = ch.codePointAt(0);
    assert.ok(!(code >= 0xD800 && code <= 0xDFFF), 'truncated text must not contain lone surrogates');
  }
  // 截断后再次脱敏：secret 不得再以明文出现
  assert.ok(!JSON.stringify(out).includes('ghp_1234567890abcdefghijklmnopqrstuv'),
    'secrets must be re-scrubbed after truncation');

  // emoji 恰好在边界：截断点落在代理对中间也不会切碎
  const boundary = { upstreamSummary: 'x'.repeat(299) + '😀😀😀' + 'y'.repeat(500) };
  const out2 = allocateBudgetAndTruncate(boundary, 1100);
  for (const ch of out2.upstreamSummary) {
    const code = ch.codePointAt(0);
    assert.ok(!(code >= 0xD800 && code <= 0xDFFF), 'boundary emoji must not be split into lone surrogates');
  }
  // 无截断路径同样保持脱敏语义
  const clean = allocateBudgetAndTruncate({ upstreamSummary: 'ok' }, 8000);
  assert.equal(clean.budgetMetrics.truncated, false);
});
