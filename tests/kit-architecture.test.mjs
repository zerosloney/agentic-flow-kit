import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDependencyGraph,
  detectCircularDependencies,
} from '../src/install/arch-guard.mjs';
import { resolveTarget } from '../src/install/target.mjs';
import { requireManifest } from '../src/install/manifest.mjs';
import { readKitVersion } from '../src/install/version.mjs';
import { sha256, canonical } from '../src/install/notary.mjs';
import { generateDerivedArtifacts, rehashDerivedArtifacts } from '../src/install/derived.mjs';
import { isObject } from '../src/kernel/is-object.mjs';
import { checkPolicyDriftSync } from '../src/install/policy-diff.mjs';
import { forgeFromRemote, originUrl, FORGE_PROVIDERS, getForgeProvider } from '../src/install/forge.mjs';
import { BASE_BOARD_PORT, shiftPort, resolveBoardPort } from '../src/install/board-port.mjs';
import {
  sanitizeExecEnv,
  redactSensitiveText,
  validateExecutionSafety,
  safeExecFileWithGuardrails,
  safeExec,
  ExecutionSafetyError,
  killProcessTree,
} from '../src/install/execution-guardrails.mjs';
import {
  FACES_REL,
  PRODUCT_KEYS,
  loadFaces,
  faceOf,
  isProductPath,
} from '../src/install/faces.mjs';

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 只守卫 src/**：全仓扫描会把 tmp/、docs/、.zcode/、migrations/ 等未跟踪或随机器
// 状态变化的目录带进图里，导致 CI 与本地扫描文件集不一致；按 src/ 前缀白名单收口。
function buildSrcGraph() {
  const full = buildDependencyGraph(KIT_ROOT, {
    exclude: ['**/templates/**', '**/tests/**', '**/bin/**', '**/tools/**'],
  });
  const graph = new Map();
  for (const [file, deps] of full) {
    if (!file.startsWith('src/')) continue;
    graph.set(file, new Set([...deps].filter((dep) => dep.startsWith('src/'))));
  }
  return graph;
}

test('repository architecture: src/ contains zero circular dependencies', () => {
  const graph = buildSrcGraph();

  const cycles = detectCircularDependencies(graph);
  assert.equal(
    cycles.length,
    0,
    `Detected circular dependencies in src/:\n${cycles.map((c) => c.join(' -> ')).join('\n')}`,
  );
});

test('repository architecture: strict layer boundaries and downward dependency flow', () => {
  const graph = buildSrcGraph();

  const layerOf = (file) => {
    const rel = file.replace(/\\/g, '/');
    if (rel.startsWith('src/kernel/')) return 'kernel';
    if (rel.startsWith('src/i18n.mjs')) return 'i18n';
    if (rel.startsWith('src/git/')) return 'git';
    if (rel.startsWith('src/hosts/')) return 'hosts';
    if (rel.startsWith('src/models/')) return 'models';
    if (rel.startsWith('src/rules/')) return 'rules';
    if (rel.startsWith('src/skills/')) return 'skills';
    if (rel.startsWith('src/ci/')) return 'ci';
    if (rel.startsWith('src/render/')) return 'render';
    if (rel.startsWith('src/install/')) return 'install';
    // workflow 是 DAG 调度领域层，纳入 domain 约束以避免反向依赖 commands/tui/cli。
    if (rel.startsWith('src/workflow/')) return 'workflow';
    // runtime 是执行面领域层：拥有宏循环/上下文/验证，依赖 workflow/agent-executor，禁止反向依赖上游。
    if (rel.startsWith('src/runtime/')) return 'runtime';
    // governance 是聚合领域层：汇总 install/skills 的治理检查并供上游 ci/tui/commands 依赖，
    // 禁止反向依赖 commands/cli/tui。
    if (rel.startsWith('src/governance/')) return 'governance';
    if (rel.startsWith('src/commands/')) return 'commands';
    if (rel.startsWith('src/tui/')) return 'tui';
    if (rel.startsWith('src/cli/')) return 'cli';
    return 'other';
  };

  const violations = [];
  for (const [file, deps] of graph.entries()) {
    const fromLayer = layerOf(file);
    // src 内每个文件都必须归入某一层：落入 other 意味着新目录逃逸出分层守卫。
    if (fromLayer === 'other') {
      violations.push(`${file} is not assigned to any layer`);
    }
    for (const dep of deps) {
      const toLayer = layerOf(dep);

      // kernel must be purely self-contained leaf
      if (fromLayer === 'kernel' && toLayer !== 'kernel') {
        violations.push(`${file} (${fromLayer}) -> ${dep} (${toLayer})`);
      }

      // domain layers (install, workflow, governance, rules, models, hosts, skills, ci, render) must never depend on upper layers (commands, tui, cli)
      if (['install', 'workflow', 'runtime', 'governance', 'rules', 'models', 'hosts', 'skills', 'ci', 'render'].includes(fromLayer)
          && ['commands', 'cli', 'tui'].includes(toLayer)) {
        violations.push(`${file} (${fromLayer}) -> ${dep} (${toLayer})`);
      }

      // hosts 是比 install 更底层的领域层：基础原语应取自 kernel，禁止 hosts 反向依赖 install（层倒灌）。
      if (fromLayer === 'hosts' && toLayer === 'install') {
        violations.push(`${file} (${fromLayer}) -> ${dep} (${toLayer})`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Architectural layer boundary violations detected:\n${violations.join('\n')}`,
  );
});

test('repository architecture: canonical exports single source of truth invariants', () => {
  assert.equal(typeof resolveTarget, 'function', 'resolveTarget must be exported from target.mjs');
  assert.equal(typeof requireManifest, 'function', 'requireManifest must be exported from manifest.mjs');
  assert.equal(typeof readKitVersion, 'function', 'readKitVersion must be exported from version.mjs');
  assert.equal(typeof sha256, 'function', 'sha256 must be exported from notary.mjs');
  assert.equal(typeof canonical, 'function', 'canonical must be exported from notary.mjs');
  assert.equal(typeof generateDerivedArtifacts, 'function', 'generateDerivedArtifacts must be exported from derived.mjs');
  assert.equal(typeof rehashDerivedArtifacts, 'function', 'rehashDerivedArtifacts must be exported from derived.mjs');
  assert.equal(typeof isObject, 'function', 'isObject must be exported from kernel/is-object.mjs');
  assert.equal(typeof checkPolicyDriftSync, 'function', 'checkPolicyDriftSync must be exported from policy-diff.mjs');
  assert.equal(typeof forgeFromRemote, 'function', 'forgeFromRemote must be exported from install/forge.mjs');
  assert.equal(typeof originUrl, 'function', 'originUrl must be exported from install/forge.mjs');
  assert.equal(typeof FORGE_PROVIDERS, 'object', 'FORGE_PROVIDERS must be exported from install/forge.mjs');
  assert.equal(typeof getForgeProvider, 'function', 'getForgeProvider must be exported from install/forge.mjs');
  assert.equal(typeof BASE_BOARD_PORT, 'number', 'BASE_BOARD_PORT must be exported from install/board-port.mjs');
  assert.equal(typeof shiftPort, 'function', 'shiftPort must be exported from install/board-port.mjs');
  assert.equal(typeof resolveBoardPort, 'function', 'resolveBoardPort must be exported from install/board-port.mjs');
  assert.equal(typeof sanitizeExecEnv, 'function', 'sanitizeExecEnv must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof redactSensitiveText, 'function', 'redactSensitiveText must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof validateExecutionSafety, 'function', 'validateExecutionSafety must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof safeExecFileWithGuardrails, 'function', 'safeExecFileWithGuardrails must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof safeExec, 'function', 'safeExec must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof ExecutionSafetyError, 'function', 'ExecutionSafetyError must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof killProcessTree, 'function', 'killProcessTree must be exported from install/execution-guardrails.mjs');
  assert.equal(typeof FACES_REL, 'string', 'FACES_REL must be exported from install/faces.mjs');
  assert.deepEqual(PRODUCT_KEYS, ['ui', 'code', 'tests', 'data'], 'PRODUCT_KEYS must be exported from install/faces.mjs');
  assert.equal(typeof loadFaces, 'function', 'loadFaces must be exported from install/faces.mjs');
  assert.equal(typeof faceOf, 'function', 'faceOf must be exported from install/faces.mjs');
  assert.equal(typeof isProductPath, 'function', 'isProductPath must be exported from install/faces.mjs');
});

test('repository architecture: src/ never imports from templates/ (reverse dependency forbidden)', () => {
  const srcRoot = path.join(KIT_ROOT, 'src');
  const templatesRoot = path.join(KIT_ROOT, 'templates');
  // 覆盖：静态 import / export ... from、动态 import(...)、require(...)。
  const specifierRe = /(?:\b(?:import|export)\s+(?:[^'"]*?\sfrom\s*)?|\b(?:import|require)\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)?)['"]([^'"]+)['"]/g;
  const offenders = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(mjs|cjs)$/i.test(entry.name)) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const content = fs.readFileSync(abs, 'utf8');
    for (const match of content.matchAll(specifierRe)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      const resolved = path.resolve(path.dirname(abs), spec);
      const relToTemplates = path.relative(templatesRoot, resolved);
      const insideTemplates = relToTemplates && !relToTemplates.startsWith('..') && !path.isAbsolute(relToTemplates);
      if (insideTemplates) {
        offenders.push(`${path.relative(KIT_ROOT, abs).replace(/\\/g, '/')} -> ${spec}`);
      }
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `src/ must not import templates/ (reverse dependency):\n${offenders.join('\n')}`,
  );
});

test('repository architecture: src/ contains no duplicate function isObject definitions', () => {
  const srcRoot = path.join(KIT_ROOT, 'src');
  const offenders = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const rel = path.relative(KIT_ROOT, abs).replace(/\\/g, '/');
    if (rel === 'src/kernel/is-object.mjs') continue;
    const content = fs.readFileSync(abs, 'utf8');
    if (/\bfunction\s+isObject\s*\(/.test(content)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Duplicate function isObject( definitions found outside src/kernel/is-object.mjs:\n${offenders.join('\n')}`,
  );
});

test('repository architecture: quoteCommandArg is defined once (src/kernel/quote-command-arg.mjs)', () => {
  const srcRoot = path.join(KIT_ROOT, 'src');
  const CANONICAL = 'src/kernel/quote-command-arg.mjs';
  const offenders = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(mjs|cjs)$/.test(entry.name)) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const rel = path.relative(KIT_ROOT, abs).replace(/\\/g, '/');
    if (rel === CANONICAL) continue;
    const content = fs.readFileSync(abs, 'utf8');
    // 只认赋值定义：import 与纯 export {} 转发不算定义。
    if (/(?:^|\n)\s*(?:export\s+)?const\s+quoteCommandArg\s*=/.test(content)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Duplicate quoteCommandArg definitions found outside ${CANONICAL}:\n${offenders.join('\n')}`,
  );
});

// KIT_ROOT 是包根路径判定，必须在 src/install/runtime-paths.mjs 单源定义：
// 多份各自 resolve(import.meta.url, '..', '..') 会在模块被搬迁或包内层级变化时静默指向不同根，
// 表现为「模板找不到 / 位置漂移」这类难以定位的故障。其余模块一律 import（允许 re-export 转发）。
test('repository architecture: KIT_ROOT is defined once (src/install/runtime-paths.mjs)', () => {
  const srcRoot = path.join(KIT_ROOT, 'src');
  const CANONICAL = 'src/install/runtime-paths.mjs';
  const offenders = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(mjs|cjs)$/.test(entry.name)) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const rel = path.relative(KIT_ROOT, abs).replace(/\\/g, '/');
    if (rel === CANONICAL) continue;
    const content = fs.readFileSync(abs, 'utf8');
    // 只认赋值定义：import 与纯 export {} 转发不算定义。
    if (/(?:^|\n)\s*(?:export\s+)?const\s+KIT_ROOT\s*=/.test(content)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `Duplicate KIT_ROOT definitions found outside ${CANONICAL} (import it instead of recomputing):\n${offenders.join('\n')}`,
  );
});

// 原 6 处定义点收敛为消费单源后，导出面须保持不变（plan / mcp / new-host 继续 re-export KIT_ROOT）。
test('repository architecture: KIT_ROOT re-exports preserve every historical export site', async () => {
  const [plan, mcp, newHost, runtimePaths] = await Promise.all([
    import('../src/install/plan.mjs'),
    import('../src/install/mcp.mjs'),
    import('../src/commands/new-host.mjs'),
    import('../src/install/runtime-paths.mjs'),
  ]);
  assert.equal(typeof plan.KIT_ROOT, 'string');
  assert.equal(plan.KIT_ROOT, runtimePaths.KIT_ROOT);
  assert.equal(mcp.KIT_ROOT, runtimePaths.KIT_ROOT);
  assert.equal(newHost.KIT_ROOT, runtimePaths.KIT_ROOT);
});

test('repository architecture: role definitions originate from src/kernel/role-registry.cjs', async () => {
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const roleRegistry = req('../src/kernel/role-registry.cjs');
  const [gateway, mcpGateway] = await Promise.all([
    import('../src/governance/agent-gateway.mjs'),
    import('../src/install/mcp-gateway.mjs'),
  ]);
  assert.deepEqual(gateway.DEFAULT_AGENT_CONTRACTS, roleRegistry.buildDefaultAgentContracts());
  assert.deepEqual(mcpGateway.DEFAULT_GATEWAY_POLICY.roles, roleRegistry.buildDefaultMcpGatewayRoles());

  const srcRoot = path.join(KIT_ROOT, 'src');
  const offenders = [];
  for (const entry of fs.readdirSync(srcRoot, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(mjs|cjs)$/i.test(entry.name)) continue;
    const abs = path.join(entry.parentPath, entry.name);
    const rel = path.relative(KIT_ROOT, abs).replace(/\\/g, '/');
    if (rel === 'src/kernel/role-registry.cjs') continue;
    const content = fs.readFileSync(abs, 'utf8');
    if (/\bGLOBAL_FORBIDDEN_PATHS\s*=/.test(content)) {
      offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], `Duplicate GLOBAL_FORBIDDEN_PATHS outside kernel/role-registry.cjs: ${offenders.join(', ')}`);
});

test('repository architecture: CLAUDE.md and AGENTS.md stay within resident context budgets', () => {
  const budgets = [
    { rel: 'CLAUDE.md', maxBytes: 20000 },
    { rel: 'AGENTS.md', maxBytes: 8000 },
  ];
  for (const { rel, maxBytes } of budgets) {
    const abs = path.join(KIT_ROOT, rel);
    const raw = fs.readFileSync(abs, 'utf8');
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    const lfBytes = Buffer.byteLength(raw.replace(/\r\n/g, '\n'), 'utf8');
    assert.ok(lfBytes <= maxBytes, `${rel} LF bytes (${lfBytes}) exceeds budget ${maxBytes}`);
    assert.ok(rawBytes <= maxBytes, `${rel} raw bytes (${rawBytes}) exceeds budget ${maxBytes}`);
  }
});

test('repository architecture: CLAUDE.md doc pointers resolve to existing files', () => {
  const text = fs.readFileSync(path.join(KIT_ROOT, 'CLAUDE.md'), 'utf8');
  const refs = [...new Set([...text.matchAll(/`(docs\/[^`\s]+\.md)`/g)].map((m) => m[1]))];
  for (const expected of [
    'docs/MODULE_MAP.md',
    'docs/dev/install-pipeline.md',
    'docs/dev/workflow-and-governance.md',
    'docs/dev/engine-templates.md',
  ]) {
    assert.ok(refs.includes(expected), `CLAUDE.md must reference ${expected}`);
  }
  for (const rel of refs) {
    assert.ok(fs.existsSync(path.join(KIT_ROOT, rel)), `CLAUDE.md references missing doc: ${rel}`);
  }
});
