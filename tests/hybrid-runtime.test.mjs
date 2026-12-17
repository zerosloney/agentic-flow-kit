import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { createGuardGateway } from '../src/governance/guard-mcp.mjs';
import {
  buildRuntimeContext,
  fitRuntimeContext,
  listRuntimeStates,
  readRuntimeState,
  runHybridRuntime,
  runVerification,
  writeRuntimeState,
} from '../src/runtime/hybrid-runtime.mjs';
import { buildCodeIndex } from '../src/runtime/code-index.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');

function fixture() {
  const dir = makeTmp('flow-kit-runtime-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'fake.mjs'), `
import fs from 'node:fs';
let raw='';
process.stdin.on('data',d=>raw+=d).on('end',()=>{
  const env=JSON.parse(raw);
  const step=env.ticket.step;
  fs.writeFileSync('seen-context.json', JSON.stringify(env.ticket.context));
  const value=step===1?'bad':'good';
  fs.writeFileSync('artifact.txt', value+'\\n');
  console.log(JSON.stringify({ok:true, summary:'step '+step, touchedFiles:['artifact.txt'], usage:{input_tokens:10,output_tokens:5,costUsd:0.01}}));
});
`, 'utf8');
  fs.writeFileSync(path.join(dir, 'check.mjs'), `
import fs from 'node:fs';
process.exit(fs.readFileSync('artifact.txt','utf8').trim()==='good'?0:1);
`, 'utf8');
  return dir;
}

function run(args, cwd) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
  });
}

test('hybrid runtime loops: verification failure feeds a repair step, then passes', async () => {
  const dir = fixture();
  const state = await runHybridRuntime({
    target: dir,
    goal: 'make artifact good',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 3,
  });
  assert.equal(state.status, 'done');
  assert.equal(state.steps.length, 2);
  assert.equal(state.steps[0].ok, true);
  assert.equal(state.lastVerification.ok, true);
  assert.equal(state.usage.totalTokens, 30);
  assert.equal(fs.readFileSync(path.join(dir, 'artifact.txt'), 'utf8').trim(), 'good');
  assert.ok(fs.existsSync(state.statePath));
});

test('hybrid runtime stops at maxSteps and can resume from persisted state', async () => {
  const dir = fixture();
  const first = await runHybridRuntime({
    target: dir,
    goal: 'resume me',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 1,
  });
  assert.equal(first.status, 'stopped');
  assert.equal(first.stopReason, 'max-steps');
  assert.equal(first.steps.length, 1);

  const resumed = await runHybridRuntime({
    target: dir,
    goal: first.goal,
    executorSpec: first.executor,
    verificationCommand: first.verificationCommand,
    maxSteps: 3,
    runId: first.runId,
    resume: true,
  });
  assert.equal(resumed.runId, first.runId);
  assert.equal(resumed.status, 'done');
  assert.equal(resumed.steps.length, 2);
  assert.equal(resumed.usage.totalTokens, 30);
});

test('hybrid runtime stops on cost budget before the next step', async () => {
  const dir = fixture();
  const state = await runHybridRuntime({
    target: dir,
    goal: 'budget',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 5,
    maxCostUsd: 0.005,
  });
  assert.equal(state.status, 'stopped');
  assert.equal(state.stopReason, 'max-cost');
  assert.equal(state.steps.length, 1);
});

test('runtime verification gateway rejects shell metacharacters', () => {
  const dir = fixture();
  const result = runVerification(dir, 'node check.mjs; rm -rf /');
  assert.equal(result.ok, false);
  assert.match(result.error, /metachar|shell|BAD_ARGS/i);
});

test('runtime CLI runs, reports and resumes a persisted session', () => {
  const dir = fixture();
  const started = run([
    'runtime', 'run', '--goal', 'cli runtime', '--executor', 'cmd:node fake.mjs',
    '--verification', 'node check.mjs', '--max-steps', '1', '--json', '--target', dir,
  ], dir);
  assert.equal(started.status, 1, started.stderr);
  const first = JSON.parse(started.stdout);
  assert.equal(first.status, 'stopped');
  assert.equal(readRuntimeState(dir, first.runId).status, 'stopped');

  const resumed = run(['runtime', 'run', '--run', first.runId, '--max-steps', '3', '--json', '--target', dir], dir);
  assert.equal(resumed.status, 0, resumed.stderr);
  const second = JSON.parse(resumed.stdout);
  assert.equal(second.status, 'done');
  assert.equal(second.steps.length, 2);

  const status = run(['runtime', 'status', '--run', first.runId, '--json', '--target', dir], dir);
  assert.equal(status.status, 0);
  assert.equal(JSON.parse(status.stdout).status, 'done');

  const list = run(['runtime', 'list', '--json', '--target', dir], dir);
  assert.equal(list.status, 0);
  assert.ok(listRuntimeStates(dir).some((s) => s.runId === first.runId));
  assert.ok(JSON.parse(list.stdout).some((s) => s.runId === first.runId));
});

test('hybrid runtime rejects an invalid verification command before spending a model step', async () => {
  const dir = fixture();
  await assert.rejects(
    runHybridRuntime({
      target: dir,
      goal: 'bad verification',
      executorSpec: 'cmd:node fake.mjs',
      verificationCommand: 'node check.mjs; rm -rf /',
    }),
    /invalid verification command/i,
  );
  assert.equal(fs.existsSync(path.join(dir, 'artifact.txt')), false);
});

test('runtime verification can run through the shared guard gateway with audit', async () => {
  const dir = fixture();
  const gateway = createGuardGateway({ target: dir, role: 'coder' });
  const state = await runHybridRuntime({
    target: dir,
    goal: 'guard verification',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 3,
    toolGateway: gateway,
  });
  assert.equal(state.status, 'done');
  assert.equal(state.guard.role, 'coder');
  assert.equal(state.lastVerification.guardDecision, 'ALLOW');
  const audit = fs.readFileSync(path.join(dir, '.agents/mcp-audit.jsonl'), 'utf8');
  assert.match(audit, /"server":"flow-kit-guard"/);
  assert.match(audit, /"tool":"guard_shell"/);
});

test('runtime blocks when the guard role denies the verification command', async () => {
  const dir = fixture();
  const gateway = createGuardGateway({ target: dir, role: 'reviewer' });
  const state = await runHybridRuntime({
    target: dir,
    goal: 'guard denial',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 3,
    toolGateway: gateway,
  });
  assert.equal(state.status, 'blocked');
  assert.equal(state.stopReason, 'DENIED_RBAC');
  assert.equal(state.steps.length, 1);
});

test('runtime CLI --guard routes verification through the guard gateway', () => {
  const dir = fixture();
  const r = run([
    'runtime', 'run', '--goal', 'cli guard', '--executor', 'cmd:node fake.mjs',
    '--verification', 'node check.mjs', '--guard', '--guard-role', 'coder', '--json', '--target', dir,
  ], dir);
  assert.equal(r.status, 0, r.stderr);
  const state = JSON.parse(r.stdout);
  assert.equal(state.status, 'done');
  assert.equal(state.lastVerification.guardDecision, 'ALLOW');
});

test('runtime CLI rejects an invalid guard role before running', () => {
  const dir = fixture();
  const r = run([
    'runtime', 'run', '--goal', 'bad role', '--executor', 'cmd:node fake.mjs',
    '--guard', '--guard-role', 'Bad!', '--target', dir,
  ], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /guard-role/);
  assert.equal(fs.existsSync(path.join(dir, 'artifact.txt')), false);
});

test('runtime resume keeps the guard gateway role from persisted state', () => {
  const dir = fixture();
  const started = run([
    'runtime', 'run', '--goal', 'guard resume', '--executor', 'cmd:node fake.mjs',
    '--verification', 'node check.mjs', '--guard', '--guard-role', 'coder',
    '--max-steps', '1', '--json', '--target', dir,
  ], dir);
  assert.equal(started.status, 1, started.stderr);
  const first = JSON.parse(started.stdout);
  assert.equal(first.status, 'stopped');

  const resumed = run(['runtime', 'run', '--run', first.runId, '--max-steps', '3', '--json', '--target', dir], dir);
  assert.equal(resumed.status, 0, resumed.stderr);
  const second = JSON.parse(resumed.stdout);
  assert.equal(second.status, 'done');
  assert.equal(second.guard.role, 'coder');
  assert.equal(second.lastVerification.guardDecision, 'ALLOW');
});

test('runtime context includes the code symbol index and can be turned off', async () => {
  const dir = fixture();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/math.mjs'), 'export function calculateSum(a,b){return a+b;}\n', 'utf8');

  await runHybridRuntime({
    target: dir,
    goal: 'fix calculateSum overflow',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 2,
  });
  const context = JSON.parse(fs.readFileSync(path.join(dir, 'seen-context.json'), 'utf8'));
  assert.ok(context.code);
  assert.ok(context.code.files.some((f) => f.path === 'src/math.mjs'));
  assert.ok(context.code.symbols.some((s) => s.name === 'calculateSum'));

  await runHybridRuntime({
    target: dir,
    goal: 'fix calculateSum overflow',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 2,
    codeIndex: false,
  });
  const without = JSON.parse(fs.readFileSync(path.join(dir, 'seen-context.json'), 'utf8'));
  assert.equal(without.code, undefined);
});

test('runtime CLI --code-index off skips the index and rejects unknown modes', () => {
  const dir = fixture();
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/math.mjs'), 'export function calculateSum(a,b){return a+b;}\n', 'utf8');
  const base = [
    'runtime', 'run', '--goal', 'fix calculateSum overflow', '--executor', 'cmd:node fake.mjs',
    '--verification', 'node check.mjs', '--max-steps', '2', '--json', '--target', dir,
  ];

  const off = run([...base, '--code-index', 'off'], dir);
  assert.equal(off.status, 0, off.stderr);
  const state = JSON.parse(off.stdout);
  assert.equal(state.codeIndex.enabled, false);
  const context = JSON.parse(fs.readFileSync(path.join(dir, 'seen-context.json'), 'utf8'));
  assert.equal(context.code, undefined);

  const bad = run([...base, '--code-index', 'vectors'], dir);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /code-index/i);
});

test('runtime context carries the diff of touched files and symbol snippets', () => {
  const dir = makeTmp('flow-kit-runtime-context-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'tracked.mjs'), 'export function calculateSum(a, b) {\n  return a + b;\n}\n', 'utf8');
  spawnSync('git', ['add', '.'], { cwd: dir });
  spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'tracked.mjs'), 'export function calculateSum(a, b) {\n  return a + b + 1;\n}\n', 'utf8');
  const index = buildCodeIndex(dir);

  const context = buildRuntimeContext(dir, {
    goal: 'fix calculateSum overflow',
    history: [{ touchedFiles: ['tracked.mjs'] }],
    codeIndex: index,
  });
  assert.match(context.diff, /tracked\.mjs/);
  assert.match(context.diff, /\+.*return a \+ b \+ 1/);
  const file = context.code.files.find((f) => f.path === 'tracked.mjs');
  assert.ok(file.snippets.some((s) => s.name === 'calculateSum' && /return a \+ b/.test(s.text)));

  const fitted = fitRuntimeContext(context, { maxChars: 900, agentsFull: '' });
  assert.equal((fitted.code?.files || []).some((f) => f.snippets), false);
});

test('runtime writes usage and failure to the project ledgers, replacing on resume', async () => {
  const dir = fixture();
  const started = await runHybridRuntime({
    target: dir,
    goal: 'ledger loop',
    executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs',
    maxSteps: 1,
  });
  assert.equal(started.status, 'stopped');
  const usageFile = path.join(dir, '.agents/usage.jsonl');
  let rows = fs.readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((r) => r.run === started.runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'fail');
  assert.equal(rows[0].role, 'executor');

  const logDir = path.join(dir, '.agents/cache/session-logs');
  const events = fs.readdirSync(logDir).flatMap((name) => fs.readFileSync(path.join(logDir, name), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l)));
  assert.ok(events.some((e) => e.id === `runtime-${started.runId}-max-steps` && e.type === 'failure'));

  const resumed = await runHybridRuntime({
    target: dir,
    runId: started.runId,
    resume: true,
    goal: 'ledger loop',
    maxSteps: 3,
  });
  assert.equal(resumed.status, 'done');
  rows = fs.readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    .filter((r) => r.run === started.runId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'pass');
});

test('runtime runs multiple verification commands in order and stops at the first failure', async () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'first.mjs'), "import fs from 'node:fs';fs.appendFileSync('order.txt','first\\n');\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'second.mjs'), "import fs from 'node:fs';fs.appendFileSync('order.txt','second\\n');\n", 'utf8');
  const state = await runHybridRuntime({
    target: dir,
    goal: 'multi verification',
    executorSpec: 'cmd:node fake.mjs',
    verificationPlan: { commands: ['node first.mjs', 'node second.mjs'], impact: null },
    maxSteps: 1,
  });
  assert.equal(state.status, 'done');
  assert.equal(state.lastVerification.mode, 'full');
  assert.equal(state.lastVerification.ok, true);
  assert.equal(state.lastVerification.commands.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'order.txt'), 'utf8'), 'first\nsecond\n');
});

test('runtime uses the impact selector and records selected mode', async () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'full.mjs'), "import fs from 'node:fs';fs.writeFileSync('full-ran.txt','1');\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'select.mjs'), [
    "import fs from 'node:fs';",
    "fs.writeFileSync('select-args.json', JSON.stringify(process.argv.slice(2)));",
    "console.log(JSON.stringify({commands:['node check.mjs']}));",
  ].join('\n'), 'utf8');
  const state = await runHybridRuntime({
    target: dir,
    goal: 'selected verification',
    executorSpec: 'cmd:node fake.mjs',
    verificationPlan: {
      commands: ['node full.mjs'],
      impact: { command: 'node select.mjs', filesFlag: '--files', maxFiles: 20 },
    },
    maxSteps: 2,
  });
  assert.equal(state.status, 'done');
  assert.equal(state.lastVerification.mode, 'selected');
  assert.ok(state.lastVerification.selectedFrom.includes('artifact.txt'));
  const selectorArgs = JSON.parse(fs.readFileSync(path.join(dir, 'select-args.json'), 'utf8'));
  assert.equal(selectorArgs[0], '--files');
  assert.ok(selectorArgs[1].split(',').includes('artifact.txt'));
  assert.equal(fs.existsSync(path.join(dir, 'full-ran.txt')), false);
});

test('runtime falls back to the full plan when the selector fails', async () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'select.mjs'), 'process.exit(2);\n', 'utf8');
  const state = await runHybridRuntime({
    target: dir,
    goal: 'fallback verification',
    executorSpec: 'cmd:node fake.mjs',
    verificationPlan: {
      commands: ['node check.mjs'],
      impact: { command: 'node select.mjs' },
    },
    maxSteps: 2,
  });
  assert.equal(state.status, 'done');
  assert.equal(state.lastVerification.mode, 'fallback-full');
  assert.equal(state.lastVerification.reason, 'selector-exit-2');
});

test('runtime CLI accepts repeated --verification and a verify plan file', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'first.mjs'), "import fs from 'node:fs';fs.writeFileSync('first.txt','1');\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'second.mjs'), "import fs from 'node:fs';fs.writeFileSync('second.txt','1');\n", 'utf8');
  const base = [
    'runtime', 'run', '--goal', 'cli verification', '--executor', 'cmd:node fake.mjs',
    '--max-steps', '1', '--json', '--target', dir,
  ];

  const repeated = run([...base, '--verification', 'node first.mjs', '--verification', 'node second.mjs'], dir);
  assert.equal(repeated.status, 0, repeated.stderr);
  const state = JSON.parse(repeated.stdout);
  assert.deepEqual(state.verificationCommands, ['node first.mjs', 'node second.mjs']);
  assert.equal(state.lastVerification.commands.length, 2);
  assert.ok(fs.existsSync(path.join(dir, 'first.txt')));
  assert.ok(fs.existsSync(path.join(dir, 'second.txt')));

  fs.writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ commands: ['node first.mjs'] }), 'utf8');
  const planned = run([...base, '--verify-plan', 'plan.json'], dir);
  assert.equal(planned.status, 0, planned.stderr);
  assert.deepEqual(JSON.parse(planned.stdout).verificationPlan, { commands: ['node first.mjs'], impact: null });

  const missing = run([...base, '--verify-plan', 'missing.json'], dir);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /验证计划/);
});

test('runtime list --stats aggregates runs, usage and verification modes', async () => {
  const dir = fixture();
  await runHybridRuntime({
    target: dir, goal: 'stats verified', executorSpec: 'cmd:node fake.mjs',
    verificationCommand: 'node check.mjs', maxSteps: 2,
  });
  await runHybridRuntime({
    target: dir, goal: 'stats unverified', executorSpec: 'cmd:node fake.mjs', maxSteps: 1,
  });
  const r = run(['runtime', 'list', '--stats', '--json', '--target', dir], dir);
  assert.equal(r.status, 0, r.stderr);
  const stats = JSON.parse(r.stdout);
  assert.equal(stats.runs, 2);
  assert.equal(stats.byStatus.done, 2);
  assert.ok(stats.usage.totalTokens > 0);
  assert.equal(stats.verification.full, 1);
  assert.equal(stats.verification.none, 1);
  assert.ok(stats.recent.length === 2);
  const human = run(['runtime', 'list', '--stats', '--target', dir], dir);
  assert.match(human.stdout, /Runtime stats — 2 runs/);
  assert.match(human.stdout, /verification: selected 0 \/ full 1/);
});

test('runtime guard quota blocks after the configured number of calls', async () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'first.mjs'), "import fs from 'node:fs';fs.writeFileSync('first.txt','1');\n", 'utf8');
  fs.writeFileSync(path.join(dir, 'second.mjs'), "import fs from 'node:fs';fs.writeFileSync('second.txt','1');\n", 'utf8');
  const gateway = createGuardGateway({ target: dir, role: 'coder', quota: { maxCalls: 1 } });
  const state = await runHybridRuntime({
    target: dir,
    goal: 'guard quota',
    executorSpec: 'cmd:node fake.mjs',
    verificationPlan: { commands: ['node first.mjs', 'node second.mjs'], impact: null },
    maxSteps: 3,
    toolGateway: gateway,
  });
  assert.equal(state.status, 'blocked');
  assert.equal(state.stopReason, 'DENIED_QUOTA');
  assert.equal(state.guard.maxCalls, 1);
  assert.equal(state.guard.calls, 2);
  assert.equal(state.guard.denied, 1);
  assert.ok(fs.existsSync(path.join(dir, 'first.txt')));
  assert.equal(fs.existsSync(path.join(dir, 'second.txt')), false);
});

test('runtime CLI validates --guard-max-calls and records the quota', () => {
  const dir = fixture();
  fs.writeFileSync(path.join(dir, 'first.mjs'), "import fs from 'node:fs';fs.writeFileSync('first.txt','1');\n", 'utf8');
  const base = [
    'runtime', 'run', '--goal', 'cli quota', '--executor', 'cmd:node fake.mjs',
    '--verification', 'node check.mjs', '--guard', '--guard-role', 'coder', '--json', '--target', dir,
  ];
  const bad = run([...base, '--guard-max-calls', '-1'], dir);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /guard-max-calls/);

  const ok = run([...base, '--guard-max-calls', '1', '--max-steps', '1'], dir);
  assert.equal(ok.status, 1, ok.stderr);
  const state = JSON.parse(ok.stdout);
  assert.equal(state.guard.maxCalls, 1);
  assert.equal(state.guard.calls, 1);
});

test('runtime attributes step guard trace via env and serves runtime trace CLI', async () => {
  const dir = makeTmp('flow-kit-runtime-trace-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const guardMcpUrl = pathToFileURL(path.join(KIT, 'src', 'governance', 'guard-mcp.mjs')).href;
  fs.writeFileSync(path.join(dir, 'step-with-guard.mjs'), `
import fs from 'node:fs';
import { createGuardGateway } from ${JSON.stringify(guardMcpUrl)};
let raw = '';
process.stdin.on('data', (d) => raw += d).on('end', () => {
  const env = JSON.parse(raw);
  const gw = createGuardGateway({ target: ${JSON.stringify(dir)}, role: 'coder' });
  const r = gw.call('guard_write', { path: 'src/out.txt', content: 'step=' + process.env.FLOW_KIT_RUNTIME_STEP });
  console.log(JSON.stringify({
    ok: r.ok,
    summary: 'wrote via guard in step ' + env.ticket.step,
    touchedFiles: ['src/out.txt'],
    seenEnv: {
      runId: process.env.FLOW_KIT_RUNTIME_RUN_ID || null,
      step: process.env.FLOW_KIT_RUNTIME_STEP || null,
    },
  }));
});
`, 'utf8');
  fs.writeFileSync(path.join(dir, 'verify-out.mjs'), "import fs from 'node:fs'; process.exit(fs.existsSync('src/out.txt') ? 0 : 1);\n", 'utf8');

  const gateway = createGuardGateway({ target: dir, role: 'coder', quota: { maxCalls: 5 } });
  const state = await runHybridRuntime({
    target: dir,
    goal: 'trace step guard calls',
    executorSpec: 'cmd:node step-with-guard.mjs',
    verificationCommand: 'node verify-out.mjs',
    maxSteps: 2,
    toolGateway: gateway,
  });
  assert.equal(state.status, 'done');
  assert.equal(state.steps[0].guardTrace.calls, 2);
  assert.equal(state.steps[0].guardTrace.allowed, 2);
  assert.equal(state.steps[0].guardTrace.denied, 0);
  assert.deepEqual(state.steps[0].guardTrace.tools, ['guard_write', 'guard_shell']);
  assert.equal(state.guardTraceSummary.calls, 2);

  const traceJson = run(['runtime', 'trace', '--run', state.runId, '--json', '--target', dir], dir);
  assert.equal(traceJson.status, 0, traceJson.stderr);
  const parsed = JSON.parse(traceJson.stdout);
  assert.equal(parsed.runId, state.runId);
  assert.equal(parsed.trace.events.length, 2);
  assert.equal(parsed.trace.events[0].runId, state.runId);
  assert.equal(parsed.trace.events[0].step, 1);

  const traceHuman = run(['runtime', 'trace', '--run', state.runId, '--target', dir], dir);
  assert.equal(traceHuman.status, 0, traceHuman.stderr);
  assert.match(traceHuman.stdout, /Runtime Trace/);
  assert.match(traceHuman.stdout, /guard_write/);
  assert.match(traceHuman.stdout, /guard_shell/);
});

test('runtime state is written atomically and corruption fails loud instead of restarting', () => {
  const dir = makeTmp('flow-kit-runtime-state-');
  const file = writeRuntimeState(dir, { runId: 'run-1', status: 'running', goal: 'keep progress' });
  assert.equal(readRuntimeState(dir, 'run-1').status, 'running');
  assert.equal(readRuntimeState(dir, 'missing'), null);

  fs.writeFileSync(file, '{"runId":"run-1",', 'utf8');
  assert.throws(
    () => readRuntimeState(dir, 'run-1'),
    /runtime state corrupted: .*run-1\.json/,
  );
});
