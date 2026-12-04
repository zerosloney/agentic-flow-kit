import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileZCodeWorkflow } from '../src/workflow/compilers/zcode.mjs';
import { compileClaudeWorkflow } from '../src/workflow/compilers/claude.mjs';
import { compileDshWorkflow } from '../src/workflow/compilers/dsh.mjs';
import { makeTmp } from './helpers/tmp.mjs';

function zcodeSpec() {
  return {
    name: 'dynamic-review',
    version: 1,
    description: 'Review every shard in parallel',
    maxConcurrency: 4,
    nodes: [
      {
        id: 'plan',
        role: 'architect',
        title: 'Plan shards',
        instruction: 'Split the task into shards.',
        action: 'work-order',
        outputSchema: {
          type: 'object',
          required: ['shards'],
          properties: { shards: { type: 'array', items: { type: 'string' } }, risk: { type: 'string' } },
        },
      },
      {
        id: 'review',
        role: 'reviewer',
        title: 'Review shards',
        instruction: 'Review the assigned shard.',
        action: 'work-order',
        dependsOn: ['plan'],
        fanOut: { from: 'plan', path: 'shards', maxItems: 4 },
        when: { outputs: { node: 'plan', path: 'risk', equals: 'L3' } },
        artifacts: [{ path: 'workflow/reports/review.json', type: 'report', required: true }],
      },
      { id: 'verify', role: 'tester', title: 'Verify', action: 'run-script', command: 'npm test', dependsOn: ['review'] },
    ],
  };
}

test('ZCode compiler emits typed agents, fan-out, conditions, commands and artifacts', () => {
  const code = compileZCodeWorkflow(zcodeSpec());
  assert.match(code, /interface plan_Output/);
  assert.match(code, /agent\("architect_plan"/);
  assert.match(code, /Promise\.all\(__items\.map/);
  assert.match(code, /getPath\(state\["plan"\], "risk"\)/);
  assert.match(code, /world\.run\("npm", \["test"\]\)/);
  assert.match(code, /artifact\.file\("review_artifact_0", "workflow\/reports\/review\.json"/);
  assert.match(code, /return \{ workflow: "dynamic-review"/);
});

test('ZCode compiler rejects approval and other unsupported portable features', () => {
  const spec = zcodeSpec();
  spec.nodes.push({ id: 'approve', role: 'governor', action: 'human-approval', dependsOn: ['verify'] });
  assert.throws(() => compileZCodeWorkflow(spec), /does not support workflow features: mid-run-approval/);
});

test('ZCode compiler rejects shell operators in command nodes', () => {
  const spec = zcodeSpec();
  spec.nodes[2].command = 'npm test && git push';
  assert.throws(() => compileZCodeWorkflow(spec), /shell operators are not allowed/);
});

function claudeSpec() {
  return {
    name: 'claude-review',
    version: 1,
    description: 'Native Claude dynamic workflow',
    maxConcurrency: 2,
    nodes: [
      {
        id: 'plan',
        role: 'architect',
        title: 'Plan',
        instruction: 'Plan the work.',
        action: 'work-order',
        outputSchema: { type: 'object', required: ['shards'], properties: { shards: { type: 'array', items: { type: 'string' } } } },
      },
      {
        id: 'review',
        role: 'reviewer',
        title: 'Review',
        instruction: 'Review each shard.',
        action: 'work-order',
        dependsOn: ['plan'],
        fanOut: { from: 'plan', path: 'shards', maxItems: 4 },
        when: { outputs: { node: 'plan', path: 'risk', equals: 'L3' } },
      },
      { id: 'audit', role: 'reviewer', title: 'Audit', instruction: 'Audit the plan.', action: 'work-order', dependsOn: ['plan'] },
    ],
  };
}

test('Claude compiler emits native meta, schemas, conditions and bounded fan-out', () => {
  const code = compileClaudeWorkflow(claudeSpec());
  assert.match(code, /export const meta/);
  assert.match(code, /schema: \{"type":"object"/);
  assert.match(code, /getPath\(state\["plan"\], "risk"\)/);
  assert.match(code, /await parallel\(__batch\.map/);
  assert.match(code, /await parallel\(\[/);
  const dir = makeTmp('flow-kit-claude-compile-');
  const file = path.join(dir, 'workflow.mjs');
  const body = code.replace(/^export const meta =[\s\S]*?^};\n/m, '');
  fs.writeFileSync(file, `async function __check() {\n${body}\n}\n`);
  const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
});

test('Claude compiler routes unsupported deterministic commands to portable engine', () => {
  const spec = claudeSpec();
  spec.nodes.push({ id: 'verify', role: 'tester', action: 'run-script', command: 'npm test', dependsOn: ['review'] });
  assert.throws(() => compileClaudeWorkflow(spec), /does not support workflow features: deterministic-command/);
});

test('Claude compiler rejects changedFiles conditions that require host I/O', () => {
  const spec = claudeSpec();
  spec.nodes[1].when = { changedFiles: ['src/**'] };
  assert.throws(() => compileClaudeWorkflow(spec), /cannot evaluate changedFiles conditions/);
});

test('DSH compiler emits a meta/script bundle with typed agents and thunk parallelism', () => {
  const bundle = JSON.parse(compileDshWorkflow(claudeSpec()));
  assert.equal(bundle.meta.name, 'claude-review');
  assert.match(bundle.script, /schema: \{"type":"object"/);
  assert.match(bundle.script, /parallel\(__batch\.map\(\(item, index\) => \(\) => agent/);
  assert.match(bundle.script, /await parallel\(\[/);
  const dir = makeTmp('flow-kit-dsh-compile-');
  const file = path.join(dir, 'workflow.mjs');
  fs.writeFileSync(file, `async function __check() {\n${bundle.script}\n}\n`);
  const checked = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
});

test('DSH compiler routes commands and changedFiles conditions to portable engine', () => {
  const commandSpec = claudeSpec();
  commandSpec.nodes.push({ id: 'verify', role: 'tester', action: 'run-script', command: 'npm test', dependsOn: ['review'] });
  assert.throws(() => compileDshWorkflow(commandSpec), /does not support workflow features: deterministic-command/);
  const conditionSpec = claudeSpec();
  conditionSpec.nodes[1].when = { changedFiles: ['src/**'] };
  assert.throws(() => compileDshWorkflow(conditionSpec), /cannot evaluate changedFiles conditions/);
});

test('compilers honor implicit condition dependencies and emit portable in conditions', () => {
  const spec = {
    name: 'implicit-condition',
    version: 1,
    nodes: [
      { id: 'consumer', role: 'reviewer', title: 'Consumer', instruction: 'Review.', action: 'work-order', when: { outputs: { node: 'producer', path: 'risk', in: ['L2', 'L3'] } } },
      { id: 'producer', role: 'architect', title: 'Producer', instruction: 'Assess risk.', action: 'work-order', outputSchema: { type: 'object', properties: { risk: { type: 'string' } } } },
    ],
  };
  for (const compile of [compileClaudeWorkflow, compileDshWorkflow]) {
    const code = compile === compileClaudeWorkflow ? compile(spec) : JSON.parse(compile(spec)).script;
    assert.ok(code.indexOf('// node: producer') < code.indexOf('// node: consumer'));
    assert.match(code, /\["L2","L3"\]\)\.some\(\(value\) => value === getPath/);
    assert.doesNotMatch(code, /as never/);
  }
  const zcode = compileZCodeWorkflow(spec);
  assert.ok(zcode.indexOf('// node: producer') < zcode.indexOf('// node: consumer'));
  assert.doesNotMatch(zcode, /as never/);
});

test('ZCode compiler neutralizes comment terminators and newlines in IR descriptions', () => {
  const injected = zcodeSpec();
  injected.description = 'evil */ const hacked = 1; /*';
  const code = compileZCodeWorkflow(injected);
  const headerEnd = code.indexOf('*/');
  assert.ok(headerEnd > 0, 'generated header comment must close');
  assert.match(code.slice(0, headerEnd), /description: evil \* \/ const hacked = 1; \/\*/);
  assert.doesNotMatch(code.slice(headerEnd + 2), /hacked/);

  const multiline = zcodeSpec();
  multiline.description = 'first line\nsecond line\r\nthird line */ tail';
  const multiCode = compileZCodeWorkflow(multiline);
  assert.match(multiCode,
    /^\/\* zcode-workflow\n+description: first line second line third line \* \/ tail\n+whenToUse: Generated by flow-kit workflow compile --host zcode\.\n+\*\//);
});
