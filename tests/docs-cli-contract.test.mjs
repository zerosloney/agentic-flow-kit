import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTmp } from './helpers/tmp.mjs';
import { COMMANDS } from '../src/cli/main.mjs';
import { resolveRuntimeHook, resolveRuntimeScript } from '../src/commands/runtime-helpers.mjs';

const KIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(KIT, 'bin', 'flow-kit.mjs');
const DOCS = ['README.md', 'docs/AI_NATIVE_ENGINE_HANDBOOK.md'];
const FLOW_KIT_RE = /(?<!agentic-)\bflow-kit\s+([a-z][a-z0-9-]*)/g;
const NPX_RE = /\bnpx\s+agentic-flow-kit\s+([a-z][a-z0-9-]*)/g;
const RUNTIME_RE = /(?<!agentic-)\bflow-kit\s+(run|hook)\s+([a-z0-9][a-z0-9._-]*)/g;
const NPX_RUNTIME_RE = /\bnpx\s+agentic-flow-kit\s+(run|hook)\s+([a-z0-9][a-z0-9._-]*)/g;

function read(rel) {
  return fs.readFileSync(path.join(KIT, rel), 'utf8');
}

function matches(text, regex) {
  const out = [];
  regex.lastIndex = 0;
  let match;
  while ((match = regex.exec(text))) out.push(match);
  return out;
}

function documentedCommands(text) {
  return new Set([
    ...matches(text, FLOW_KIT_RE).map((m) => m[1]),
    ...matches(text, NPX_RE).map((m) => m[1]),
  ]);
}

function runtimeRefs(text) {
  return [
    ...matches(text, RUNTIME_RE).map((m) => ({ kind: m[1], name: m[2] })),
    ...matches(text, NPX_RUNTIME_RE).map((m) => ({ kind: m[1], name: m[2] })),
  ];
}

test('README and handbook only document top-level commands accepted by the CLI', () => {
  for (const rel of DOCS) {
    const commands = documentedCommands(read(rel));
    assert.ok(commands.size > 0, `${rel} should document flow-kit commands`);
    const unknown = [...commands].filter((command) => !COMMANDS.includes(command)).sort();
    assert.deepEqual(unknown, [], `${rel} documents unknown commands: ${unknown.join(', ')}`);
  }
});

test('README and handbook do not contain retired CLI forms', () => {
  const retired = [
    /\bflow-kit\s+init\b/,
    /\bflow-kit\s+pipeline-run\b/,
    /\bflow-kit\s+run\s+pre-write-check\.cjs\b/,
    /\b(?:flow-kit|agentic-flow-kit)\s+[^\n`]*--host(?:\s|=|`)/,
    /\b(?:flow-kit|agentic-flow-kit)\s+[^\n`]*--yes\b/,
  ];
  for (const rel of DOCS) {
    const text = read(rel);
    for (const pattern of retired) {
      assert.doesNotMatch(text, pattern, `${rel} contains retired CLI form ${pattern}`);
    }
  }
});

test('documented runtime script and hook references resolve', () => {
  for (const rel of DOCS) {
    for (const ref of runtimeRefs(read(rel))) {
      if (ref.kind === 'run') {
        assert.doesNotThrow(() => resolveRuntimeScript(ref.name), `${rel}: unknown runtime script ${ref.name}`);
      } else {
        assert.doesNotThrow(() => resolveRuntimeHook(ref.name), `${rel}: unknown runtime hook ${ref.name}`);
      }
    }
  }
});

test('handbook HTML stays in sync with its Markdown source', () => {
  const tmp = makeTmp('flow-kit-docs-html-');
  const docsDir = path.join(tmp, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  fs.copyFileSync(path.join(KIT, 'docs', 'build-handbook-html.mjs'), path.join(docsDir, 'build-handbook-html.mjs'));
  fs.copyFileSync(path.join(KIT, 'docs', 'AI_NATIVE_ENGINE_HANDBOOK.md'), path.join(docsDir, 'AI_NATIVE_ENGINE_HANDBOOK.md'));

  const result = spawnSync(process.execPath, [path.join(docsDir, 'build-handbook-html.mjs')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const normalize = (text) => text.replace(/\r\n/g, '\n');
  assert.equal(
    normalize(fs.readFileSync(path.join(docsDir, 'AI_NATIVE_ENGINE_HANDBOOK.html'), 'utf8')),
    normalize(read('docs/AI_NATIVE_ENGINE_HANDBOOK.html')),
    'run node docs/build-handbook-html.mjs after editing the handbook Markdown',
  );
});

test('the documented non-interactive install example is accepted by the CLI', () => {
  const dir = makeTmp('flow-kit-docs-install-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const result = spawnSync(process.execPath, [
    BIN,
    'install',
    '--agent', 'claude',
    '--agent', 'trae',
    '--stack', 'node',
    '--lang', 'zh-CN',
    '--target', '.',
    '--dry-run',
    '--json',
  ], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([...output.hosts].sort(), ['claude', 'trae']);
  assert.equal(output.dryRun, true);
});
