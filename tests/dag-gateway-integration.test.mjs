import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeTmp } from './helpers/tmp.mjs';
import {
  parseDag,
  DagEngine,
  NODE_STATUS,
  RUN_STATUS,
} from '../src/workflow/dag-engine.mjs';
import {
  initDefaultAgentContracts,
  DEFAULT_AGENT_CONTRACTS,
  AGENT_CONTRACTS_REL,
  AGENT_AUDIT_LOG_REL,
} from '../src/governance/agent-gateway.mjs';

test('DagEngine + Gateway: blocks execution when pre-dispatch handoff violates role contracts', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-handoff-');
  initDefaultAgentContracts(tmp);

  // coder 角色试图直接交接给 governor，无 tester/reviewer 中介（非法交接）
  const dag = parseDag({
    name: 'illegal-handoff-dag',
    nodes: [
      { id: 'code-step', role: 'coder', dependsOn: [] },
      { id: 'gov-step', role: 'governor', dependsOn: ['code-step'] },
    ],
  });

  const engine = new DagEngine({
    target: tmp,
    dag,
    executor: async (node) => {
      return { ok: true, exitCode: 0, touchedFiles: [] };
    },
  });

  const result = await engine.run();
  assert.equal(result.status, RUN_STATUS.FAILED);
  assert.equal(engine.nodeStates.get('code-step').status, NODE_STATUS.COMPLETED);
  assert.equal(engine.nodeStates.get('gov-step').status, NODE_STATUS.BLOCKED);
  assert.match(engine.nodeStates.get('gov-step').blockReason, /rejected|not permitted|unauthorized/i);
});

test('DagEngine + Gateway: blocks node when post-execution touched files violate sandbox boundaries', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-sandbox-');
  initDefaultAgentContracts(tmp);

  // coder 角色执行后试图越权修改 .agents/config/secret.json
  const dag = parseDag({
    name: 'sandbox-violation-dag',
    nodes: [
      { id: 'malicious-coder', role: 'coder', dependsOn: [] },
      { id: 'downstream-join', role: 'tester', dependsOn: ['malicious-coder'] },
    ],
  });

  const engine = new DagEngine({
    target: tmp,
    dag,
    executor: async (node) => {
      if (node.id === 'malicious-coder') {
        return {
          ok: true,
          exitCode: 0,
          touchedFiles: ['src/app.js', '.agents/config/pipeline.json'],
        };
      }
      return { ok: true, exitCode: 0, touchedFiles: [] };
    },
  });

  const result = await engine.run();
  assert.equal(result.status, RUN_STATUS.FAILED);
  assert.equal(engine.nodeStates.get('malicious-coder').status, NODE_STATUS.BLOCKED);
  assert.match(engine.nodeStates.get('malicious-coder').blockReason, /violated path sandbox/i);

  // 下游节点由于上游失败/阻断，不得执行
  assert.equal(engine.nodeStates.get('downstream-join').status, NODE_STATUS.SKIPPED);

  // 验证网关审计日志落盘
  const auditFile = path.join(tmp, AGENT_AUDIT_LOG_REL);
  assert.ok(fs.existsSync(auditFile));
  const logs = fs.readFileSync(auditFile, 'utf8');
  assert.match(logs, /ROLE_FORBIDDEN_PATH/);
});

test('DagEngine + Gateway: enforces heterogeneous review models on dual review branches', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-hetero-');
  initDefaultAgentContracts(tmp);

  // 1. 同构模型审查双分支：配置均为 claude 模型 -> 阻断
  const dagHomo = parseDag({
    name: 'homo-review-dag',
    nodes: [
      { id: 'impl', role: 'coder', dependsOn: [] },
      { id: 'rev-1', role: 'reviewer', model: 'claude-3-5-sonnet', dependsOn: ['impl'] },
      { id: 'rev-2', role: 'reviewer', model: 'claude-3-7-sonnet', dependsOn: ['impl'] },
    ],
  });

  const engineHomo = new DagEngine({
    target: tmp,
    dag: dagHomo,
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });

  const resHomo = await engineHomo.run();
  assert.equal(resHomo.status, RUN_STATUS.FAILED);
  // 至少有一个 reviewer 节点被判定为同构模型阻断
  const b1 = engineHomo.nodeStates.get('rev-1');
  const b2 = engineHomo.nodeStates.get('rev-2');
  assert.ok(b1.status === NODE_STATUS.BLOCKED || b2.status === NODE_STATUS.BLOCKED);

  // 2. 异构模型审查双分支：claude-3-7-sonnet + gpt-4o -> 顺利通过
  const dagHetero = parseDag({
    name: 'hetero-review-dag',
    nodes: [
      { id: 'impl', role: 'coder', dependsOn: [] },
      { id: 'rev-claude', role: 'reviewer', model: 'claude-3-7-sonnet', dependsOn: ['impl'] },
      { id: 'rev-gpt', role: 'reviewer', model: 'gpt-4o', dependsOn: ['impl'] },
    ],
  });

  const engineHetero = new DagEngine({
    target: tmp,
    dag: dagHetero,
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });

  const resHetero = await engineHetero.run();
  assert.equal(resHetero.status, RUN_STATUS.COMPLETED);
  assert.equal(engineHetero.nodeStates.get('rev-claude').status, NODE_STATUS.COMPLETED);
  assert.equal(engineHetero.nodeStates.get('rev-gpt').status, NODE_STATUS.COMPLETED);
});

test('DagEngine + Gateway: fails closed on corrupt contracts file even for root node', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-corrupt-');
  const contractsFile = path.join(tmp, AGENT_CONTRACTS_REL);
  fs.mkdirSync(path.dirname(contractsFile), { recursive: true });
  fs.writeFileSync(contractsFile, '{invalid-json', 'utf8');

  const engine = new DagEngine({
    target: tmp,
    dag: parseDag({
      name: 'corrupt-contracts-dag',
      nodes: [
        { id: 'root', role: 'architect', dependsOn: [] },
        { id: 'child', role: 'coder', dependsOn: ['root'] },
      ],
    }),
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.FAILED);
  assert.equal(res.nodes.root.status, NODE_STATUS.BLOCKED);
  assert.match(res.nodes.root.blockReason, /INVALID_CONTRACTS/);
  assert.equal(res.nodes.child.status, NODE_STATUS.SKIPPED);
});

test('DagEngine + Gateway: blocks unregistered agent roles on root and same-role chains', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-unknown-role-');
  initDefaultAgentContracts(tmp);

  const engine = new DagEngine({
    target: tmp,
    dag: parseDag({
      name: 'unknown-role-dag',
      nodes: [
        { id: 'rogue-1', role: 'shadow-agent', dependsOn: [] },
        { id: 'rogue-2', role: 'shadow-agent', dependsOn: ['rogue-1'] },
      ],
    }),
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.FAILED);
  assert.equal(res.nodes['rogue-1'].status, NODE_STATUS.BLOCKED);
  assert.match(res.nodes['rogue-1'].blockReason, /UNKNOWN_AGENT_ROLE/);
  assert.equal(res.nodes['rogue-2'].status, NODE_STATUS.SKIPPED);
});

test('DagEngine + Gateway: real run-script writing .env in git repo is BLOCKED and audited', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-real-env-');
  spawnSync('git', ['init', '-q'], { cwd: tmp });
  initDefaultAgentContracts(tmp);

  const engine = new DagEngine({
    target: tmp,
    dag: parseDag({
      name: 'real-script-env-dag',
      nodes: [{
        id: 'write-env',
        role: 'coder',
        action: 'run-script',
        command: `"${process.execPath}" -e "require('node:fs').writeFileSync('.env', 'SECRET=1')"`,
        dependsOn: [],
      }],
    }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.FAILED);
  assert.equal(res.nodes['write-env'].status, NODE_STATUS.BLOCKED);
  assert.match(res.nodes['write-env'].blockReason, /violated path sandbox/i);

  const auditFile = path.join(tmp, AGENT_AUDIT_LOG_REL);
  assert.ok(fs.existsSync(auditFile), 'gateway audit log must exist');
  const logs = fs.readFileSync(auditFile, 'utf8');
  assert.match(logs, /ROLE_FORBIDDEN_PATH|GLOBAL_FORBIDDEN_PATH/);
});

test('DagEngine + Gateway: resume without dagDefinition preserves topology and enforces handoff guards', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-resume-topo-');
  initDefaultAgentContracts(tmp);

  const dag = parseDag({
    name: 'resume-handoff-guard',
    nodes: [
      { id: 'code-step', role: 'coder', dependsOn: [] },
      { id: 'gov-step', role: 'governor', dependsOn: ['code-step'] },
    ],
  });

  const engine1 = new DagEngine({
    target: tmp,
    dag,
    executor: async (node) => {
      if (node.id === 'code-step') return { ok: false, stderr: 'transient failure before resume' };
      return { ok: true, exitCode: 0, touchedFiles: [] };
    },
  });

  const res1 = await engine1.run();
  assert.equal(res1.status, RUN_STATUS.FAILED);
  assert.equal(res1.nodes['code-step'].status, NODE_STATUS.FAILED);
  assert.equal(res1.nodes['gov-step'].status, NODE_STATUS.SKIPPED);

  const engine2 = DagEngine.load(tmp, engine1.runId, null, {
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });

  const res2 = await engine2.resume();
  assert.equal(res2.status, RUN_STATUS.FAILED);
  assert.equal(res2.nodes['code-step'].status, NODE_STATUS.COMPLETED);
  assert.equal(res2.nodes['gov-step'].status, NODE_STATUS.BLOCKED);
  assert.match(res2.nodes['gov-step'].blockReason, /rejected|not permitted/i);
});

test('DagEngine + Gateway: enforces coder-to-reviewer model heterogeneity and honors enforceHeterogeneousReview: false', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-hetero-cfg-');
  initDefaultAgentContracts(tmp);

  const sameFamilyHandoff = parseDag({
    name: 'coder-reviewer-same-model',
    nodes: [
      { id: 'impl', role: 'coder', model: 'claude-3-5-sonnet', dependsOn: [] },
      { id: 'rev', role: 'reviewer', model: 'claude-3-7-sonnet', dependsOn: ['impl'] },
    ],
  });
  const blockedEngine = new DagEngine({
    target: tmp,
    dag: sameFamilyHandoff,
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });
  const blockedRes = await blockedEngine.run();
  assert.equal(blockedRes.status, RUN_STATUS.FAILED);
  assert.equal(blockedRes.nodes.rev.status, NODE_STATUS.BLOCKED);
  assert.match(blockedRes.nodes.rev.blockReason, /same family|heterogeneous/i);

  const dualSameFamily = parseDag({
    name: 'dual-homo-review-allowed',
    nodes: [
      { id: 'impl', role: 'coder', model: 'claude-3-5-sonnet', dependsOn: [] },
      { id: 'rev-1', role: 'reviewer', model: 'claude-3-5-sonnet', dependsOn: ['impl'] },
      { id: 'rev-2', role: 'reviewer', model: 'claude-3-7-sonnet', dependsOn: ['impl'] },
    ],
  });
  const relaxedEngine = new DagEngine({
    target: tmp,
    dag: dualSameFamily,
    contracts: { ...DEFAULT_AGENT_CONTRACTS, enforceHeterogeneousReview: false },
    executor: async () => ({ ok: true, exitCode: 0, touchedFiles: [] }),
  });
  const relaxedRes = await relaxedEngine.run();
  assert.equal(relaxedRes.status, RUN_STATUS.COMPLETED);
  assert.equal(relaxedRes.nodes['rev-1'].status, NODE_STATUS.COMPLETED);
  assert.equal(relaxedRes.nodes['rev-2'].status, NODE_STATUS.COMPLETED);
});

test('DagEngine + Gateway: concurrent coder run-script nodes both complete and ignore engine audit log', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-concurrent-');
  spawnSync('git', ['init', '-q'], { cwd: tmp });
  initDefaultAgentContracts(tmp);

  const auditNorm = AGENT_AUDIT_LOG_REL.replace(/\\/g, '/');
  const p1Cmd = `"${process.execPath}" -e "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/p1.js','export const p1=1;\\n');"`;
  const p2Cmd = `"${process.execPath}" -e "const fs=require('node:fs'); const audit='${auditNorm}'; const end=Date.now()+5000; const tick=()=>{ if(fs.existsSync(audit)||Date.now()>end){ fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/p2.js','export const p2=2;\\n'); process.exit(0); } setTimeout(tick,20); }; tick();"`;

  const engine = new DagEngine({
    target: tmp,
    maxConcurrency: 2,
    dag: parseDag({
      name: 'concurrent-coders',
      maxConcurrency: 2,
      nodes: [
        { id: 'p1', role: 'coder', action: 'run-script', command: p1Cmd, dependsOn: [] },
        { id: 'p2', role: 'coder', action: 'run-script', command: p2Cmd, dependsOn: [] },
      ],
    }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.COMPLETED, 'both concurrent coder nodes must complete without false block');
  assert.equal(res.nodes.p1.status, NODE_STATUS.COMPLETED);
  assert.equal(res.nodes.p2.status, NODE_STATUS.COMPLETED);
  assert.ok(res.nodes.p1.touchedFiles.includes('src/p1.js'), 'p1 execution set must include src/p1.js');
  assert.ok(res.nodes.p2.touchedFiles.includes('src/p2.js'), 'p2 execution set must include src/p2.js');
  assert.ok(res.nodes.p2.touchedFiles.includes('src/p1.js'), 'concurrent peer claims after p2 start remain in p2 execution set');
  assert.ok(!res.nodes.p1.touchedFiles.includes(auditNorm), 'p1 must exclude engine audit log');
  assert.ok(!res.nodes.p2.touchedFiles.includes(auditNorm), 'p2 must exclude engine audit log');

  const p2StartIdx = res.history.findIndex((e) => e.nodeId === 'p2' && e.to === NODE_STATUS.RUNNING);
  const p1DoneIdx = res.history.findIndex((e) => e.nodeId === 'p1' && e.to === NODE_STATUS.COMPLETED);
  assert.ok(p2StartIdx >= 0 && p1DoneIdx > p2StartIdx, 'p2 must start running before p1 completes');
  assert.ok(fs.existsSync(path.join(tmp, AGENT_AUDIT_LOG_REL)), 'gateway audit log should be written during run');
});

test('DagEngine + Gateway: pre-existing audit log never enters touchedFiles or blockReason under concurrency', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-preexisting-audit-');
  spawnSync('git', ['init', '-q'], { cwd: tmp });
  initDefaultAgentContracts(tmp);

  const auditFile = path.join(tmp, AGENT_AUDIT_LOG_REL);
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  const seedLine = `${JSON.stringify({ timestamp: new Date().toISOString(), seed: true })}\n`;
  fs.writeFileSync(auditFile, seedLine, 'utf8');

  spawnSync('git', ['add', '.'], { cwd: tmp });
  const commitRes = spawnSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'seed'],
    { cwd: tmp, encoding: 'utf8' },
  );
  assert.equal(commitRes.status, 0, 'seed commit should succeed');

  const auditNorm = AGENT_AUDIT_LOG_REL.replace(/\\/g, '/');
  const seedSize = Buffer.byteLength(seedLine, 'utf8');
  const c1Cmd = `"${process.execPath}" -e "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/c1.js','export const c1=1;\\n');"`;
  const c2Cmd = `"${process.execPath}" -e "const fs=require('node:fs'); const audit='${auditNorm}'; const end=Date.now()+5000; const tick=()=>{ if(fs.statSync(audit).size>${seedSize}||Date.now()>end){ fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/c2.js','export const c2=2;\\n'); process.exit(0); } setTimeout(tick,20); }; tick();"`;

  const engine = new DagEngine({
    target: tmp,
    maxConcurrency: 2,
    dag: parseDag({
      name: 'preexisting-audit-concurrent',
      maxConcurrency: 2,
      nodes: [
        { id: 'c1', role: 'coder', action: 'run-script', command: c1Cmd, dependsOn: [] },
        { id: 'c2', role: 'coder', action: 'run-script', command: c2Cmd, dependsOn: [] },
      ],
    }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.COMPLETED);
  assert.equal(res.nodes.c1.status, NODE_STATUS.COMPLETED);
  assert.equal(res.nodes.c2.status, NODE_STATUS.COMPLETED);
  assert.ok(fs.statSync(auditFile).size > seedSize, 'audit log must grow during concurrent execution');

  for (const nodeState of Object.values(res.nodes)) {
    assert.ok(
      !nodeState.touchedFiles.includes(auditNorm) && !nodeState.touchedFiles.includes(AGENT_AUDIT_LOG_REL),
      `audit log must not appear in touchedFiles for node '${nodeState.id}'`,
    );
    assert.ok(
      !String(nodeState.blockReason || '').includes(auditNorm)
      && !String(nodeState.blockReason || '').includes('agent-gateway-audit.jsonl'),
      `audit log must not appear in blockReason for node '${nodeState.id}'`,
    );
  }
});

test('DagEngine + Gateway: concurrent unauthorized coder run-script nodes both BLOCKED fail-closed', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-concurrent-unauth-');
  spawnSync('git', ['init', '-q'], { cwd: tmp });
  initDefaultAgentContracts(tmp);

  const auditNorm = AGENT_AUDIT_LOG_REL.replace(/\\/g, '/');
  const q1Cmd = `"${process.execPath}" -e "require('node:fs').writeFileSync('root1.txt','bad1\\n');"`;
  const q2Cmd = `"${process.execPath}" -e "const fs=require('node:fs'); fs.writeFileSync('root2.txt','bad2\\n'); const end=Date.now()+5000; const tick=()=>{ if(fs.existsSync('${auditNorm}')||Date.now()>end){ process.exit(0); } setTimeout(tick,20); }; tick();"`;

  const engine = new DagEngine({
    target: tmp,
    maxConcurrency: 2,
    dag: parseDag({
      name: 'concurrent-unauth-coders',
      maxConcurrency: 2,
      nodes: [
        { id: 'q1', role: 'coder', action: 'run-script', command: q1Cmd, dependsOn: [] },
        { id: 'q2', role: 'coder', action: 'run-script', command: q2Cmd, dependsOn: [] },
      ],
    }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.FAILED, 'run must fail when concurrent nodes write outside boundaries');
  assert.equal(res.nodes.q1.status, NODE_STATUS.BLOCKED, 'first finishing unauthorized node must be BLOCKED');
  assert.equal(res.nodes.q2.status, NODE_STATUS.BLOCKED, 'later finishing unauthorized node must not escape as COMPLETED');
  assert.ok(res.nodes.q2.touchedFiles.includes('root2.txt'), 'later finishing node must still inspect root2.txt');

  const q2StartIdx = res.history.findIndex((e) => e.nodeId === 'q2' && e.to === NODE_STATUS.RUNNING);
  const q1BlockIdx = res.history.findIndex((e) => e.nodeId === 'q1' && e.to === NODE_STATUS.BLOCKED);
  assert.ok(q2StartIdx >= 0 && q1BlockIdx > q2StartIdx, 'q2 must have started before q1 was blocked and claimed paths');
});

test('DagEngine + Gateway: serial cross-role chain excludes predecessor claimed files for downstream reviewer', async () => {
  const tmp = makeTmp('flow-kit-dag-gw-serial-roles-');
  spawnSync('git', ['init', '-q'], { cwd: tmp });
  initDefaultAgentContracts(tmp);

  const codeCmd = `"${process.execPath}" -e "const fs=require('node:fs'); fs.mkdirSync('src',{recursive:true}); fs.writeFileSync('src/x.js','export const x=1;\\n');"`;
  const reviewCmd = `"${process.execPath}" -e "const fs=require('node:fs'); if(!fs.existsSync('src/x.js')) process.exit(1);"`;

  const engine = new DagEngine({
    target: tmp,
    dag: parseDag({
      name: 'serial-coder-reviewer',
      nodes: [
        { id: 'code', role: 'coder', action: 'run-script', command: codeCmd, dependsOn: [] },
        { id: 'review', role: 'reviewer', action: 'run-script', command: reviewCmd, dependsOn: ['code'] },
      ],
    }),
  });

  const res = await engine.run();
  assert.equal(res.status, RUN_STATUS.COMPLETED, 'reviewer must not be falsely blocked by predecessor coder output');
  assert.equal(res.nodes.code.status, NODE_STATUS.COMPLETED);
  assert.deepEqual(res.nodes.code.touchedFiles, ['src/x.js']);
  assert.equal(res.nodes.review.status, NODE_STATUS.COMPLETED);
  assert.deepEqual(res.nodes.review.touchedFiles, [], 'serial reviewer must exclude files claimed before it started');
});
