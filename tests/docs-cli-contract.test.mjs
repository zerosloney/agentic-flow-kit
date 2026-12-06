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
const DOCS = ['README.md', 'docs/AI_NATIVE_ENGINE_HANDBOOK.md', 'docs/signing-trust-runbook.md'];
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

test('signing runbook covers rotation, revocation and leak response with safe key handling', () => {
  const text = read('docs/signing-trust-runbook.md');
  for (const heading of ['## 2. 责任与记录', '## 5. 轮换', '## 6. 撤销', '## 7. 私钥泄露应急', '## 8. 验证清单']) {
    assert.ok(text.includes(heading), `signing runbook missing ${heading}`);
  }
  assert.match(text, /私钥不得进入 git、日志、聊天或工件包/);
  assert.match(text, /verify-sig --key/);
  assert.match(text, /不查询信任库/);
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

test('handbook internal anchor links stay in the current page', () => {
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
  const html = fs.readFileSync(path.join(docsDir, 'AI_NATIVE_ENGINE_HANDBOOK.html'), 'utf8');
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]));
  const internalLinks = [...html.matchAll(/<a\s+href="#([^"]+)"[^>]*>/g)].map((match) => ({
    href: match[1],
    tag: match[0],
  }));
  assert.ok(internalLinks.length > 0, 'handbook should render internal anchor links');
  for (const link of internalLinks) {
    assert.doesNotMatch(link.tag, /target="_blank"/, `internal link should not open a new tab: ${link.tag}`);
    assert.ok(ids.has(link.href), `internal anchor target does not exist: #${link.href}`);
  }
});

test('handbook table of contents exposes nested navigation and focusable heading targets', () => {
  const html = read('docs/AI_NATIVE_ENGINE_HANDBOOK.html');
  assert.match(html, /<nav class="toc" aria-label="手册目录">/);
  assert.match(html, /aria-current/, 'handbook table of contents should expose the current section');

  const headingTags = [...html.matchAll(/<h[1-6]\b[^>]*class="heading-anchor"[^>]*>/g)].map((match) => match[0]);
  assert.ok(headingTags.length > 0, 'handbook should render heading targets');
  for (const tag of headingTags) {
    assert.match(tag, /tabindex="-1"/, `heading target should be programmatically focusable: ${tag}`);
  }

  const tocLevels = new Set(
    [...html.matchAll(/<li class="toc-item toc-h([1-4])">/g)].map((match) => match[1]),
  );
  assert.deepEqual([...tocLevels].sort(), ['1', '2', '3', '4']);
  assert.ok(
    (html.match(/<ul class="toc-list">/g) || []).length > 1,
    'handbook table of contents should preserve heading nesting',
  );
});

test('handbook Mermaid diagrams keep readable natural size in scrollable regions', () => {
  const html = read('docs/AI_NATIVE_ENGINE_HANDBOOK.html');
  assert.match(html, /flowchart:\s*\{\s*useMaxWidth:\s*false/);
  assert.match(html, /class="mermaid-scroll"[^>]*role="region"[^>]*tabindex="0"/);
  assert.match(html, /\.mermaid-scroll > svg,[\s\S]*?max-width:\s*none !important/);
  assert.match(html, /<figcaption>横向滚动查看完整图/);
});

function documentedInstallCommand(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*npx\s+agentic-flow-kit\s+install\b/.test(line));
  assert.notEqual(start, -1, 'handbook should document a non-interactive npx install command');
  const parts = [];
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const continued = line.endsWith('\\');
    parts.push(continued ? line.slice(0, -1).trim() : line);
    if (!continued) break;
  }
  return parts.join(' ');
}

function splitCommand(command) {
  return (command.match(/"[^"]*"|'[^']*'|\S+/g) || [])
    .map((token) => token.replace(/^(['"])(.*)\1$/, '$2'));
}

test('the documented non-interactive install example is accepted by the CLI', () => {
  const command = documentedInstallCommand(read('docs/AI_NATIVE_ENGINE_HANDBOOK.md'));
  const args = splitCommand(command).slice(2);
  assert.equal(args[0], 'install', `expected an install command, got: ${command}`);
  const documentedAgents = args.filter((token, index) => index > 0 && args[index - 1] === '--agent');
  assert.ok(documentedAgents.length > 0, 'install example should pass at least one --agent');

  const dir = makeTmp('flow-kit-docs-install-');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  const result = spawnSync(process.execPath, [BIN, ...args, '--dry-run', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, FLOW_KIT_TEST: '1' },
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.deepEqual([...output.hosts].sort(), [...documentedAgents].sort());
  assert.equal(output.dryRun, true);
});
