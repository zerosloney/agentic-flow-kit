import vm from 'node:vm';
import { hashText } from '../kernel/index.mjs';
import { hostWorkflowInfo } from '../hosts/registry.mjs';
import { validateWorkflow, workflowFeatures, missingWorkflowFeatures } from './ir.mjs';
import { compileWorkflow, supportedWorkflowCompilerHosts } from './compilers/index.mjs';
import { safeIdentifier } from './compilers/common.mjs';

function stripClaudeMeta(code) {
  return String(code).replace(/^export const meta =[\s\S]*?^};\n/m, '');
}

function stripZCodeTypes(code) {
  return String(code)
    .replace(/^interface .*$/gm, '')
    .replace(/\bvalue: unknown\b/g, 'value')
    .replace(/\bdotPath: string\b/g, 'dotPath')
    .replace(/\bcurrent: unknown\b/g, 'current')
    .replace(/\bpatterns: string\[\]/g, 'patterns')
    .replace(/\): Promise<boolean>/g, ')')
    .replace(/\): unknown/g, ')')
    .replace(/\bmatches: string\[\]/g, 'matches')
    .replace(/const state: Record<string, unknown>/g, 'const state')
    .replace(/\.ask<[^>]+>/g, '.ask')
    .replace(/ as Record<string, unknown>/g, '')
    .replace(/ as never/g, '');
}

function schemaValue(schema, seed = 'value') {
  if (!schema) return { value: seed };
  switch (schema.type) {
    case 'string': return seed;
    case 'number':
    case 'integer': return 1;
    case 'boolean': return true;
    case 'array': return [`${seed}-1`, `${seed}-2`];
    case 'object': {
      const value = {};
      for (const [key, child] of Object.entries(schema.properties || {})) value[key] = schemaValue(child, key);
      return value;
    }
    default: return seed;
  }
}

function createFakeRuntime(spec, fixtures = {}) {
  const calls = { agents: [], phases: [], commands: [], artifacts: [], logs: [] };
  const defaults = new Map();
  const nameToNode = new Map();
  for (const node of spec.nodes) {
    if (node.outputSchema) defaults.set(node.id, schemaValue(node.outputSchema, node.id));
    nameToNode.set(`${safeIdentifier(node.role || 'worker')}_${safeIdentifier(node.id)}`, node.id);
  }

  function outputFor(nodeId, prompt) {
    if (fixtures.outputs && Object.prototype.hasOwnProperty.call(fixtures.outputs, nodeId)) {
      return structuredClone(fixtures.outputs[nodeId]);
    }
    if (defaults.has(nodeId)) return structuredClone(defaults.get(nodeId));
    return { node: nodeId, ok: true };
  }

  function agent(first, options = {}) {
    if (Object.prototype.hasOwnProperty.call(options, 'label')) {
      const label = String(options.label);
      const rawNodeId = label.split(':')[0];
      const nodeId = nameToNode.get(rawNodeId) || rawNodeId;
      if (options.phase) calls.phases.push(String(options.phase));
      calls.agents.push({ label, nodeId, prompt: String(first || '') });
      return Promise.resolve(outputFor(nodeId, first));
    }
    const name = String(first || '');
    const nodeId = nameToNode.get(name) || name;
    return {
      ask: async (prompt) => {
        calls.agents.push({ label: name, nodeId, prompt: String(prompt || '') });
        return outputFor(nodeId, prompt);
      },
    };
  }

  async function parallel(tasks) {
    return Promise.all(tasks.map((task) => typeof task === 'function' ? task() : task));
  }

  async function pipeline(items, fn) {
    return Promise.all(items.map((item, index) => fn(item, index)));
  }

  const globals = {
    agent,
    parallel,
    pipeline,
    phase: (name) => calls.phases.push(String(name)),
    log: (message) => calls.logs.push(String(message)),
    world: {
      run: async (command, args = [], options = {}) => {
        const key = `${command} ${args.join(' ')}`.trim();
        calls.commands.push({ command, args, options });
        return fixtures.commands?.[key] || { exitCode: 0, stdout: '', stderr: '' };
      },
    },
    artifact: {
      file: async (id, path, options = {}) => {
        calls.artifacts.push({ id, path, options });
        return { id, version: 1 };
      },
    },
    git: {
      changedFiles: async () => Array.isArray(fixtures.changedFiles) ? fixtures.changedFiles : [],
    },
    files: {
      glob: async (pattern) => Array.isArray(fixtures.glob?.[pattern]) ? fixtures.glob[pattern] : [],
    },
  };
  return { globals, calls };
}

function normalizeTrace(result, calls) {
  const nodes = Object.entries(result?.nodes || {})
    .map(([id, value]) => ({ id, status: value?.skipped ? 'SKIPPED' : 'COMPLETED', value }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    nodes,
    phases: [...new Set(calls.phases)].sort(),
    commands: calls.commands,
    artifacts: calls.artifacts,
    agents: calls.agents.map(({ nodeId }) => ({ nodeId })).sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  };
}

async function executeCompiledWorkflow(host, content, spec, fixtures) {
  let body;
  if (host === 'claude') body = stripClaudeMeta(content);
  else if (host === 'dsh') body = JSON.parse(content).script;
  else body = stripZCodeTypes(content);
  const runtime = createFakeRuntime(spec, fixtures);
  const context = vm.createContext(runtime.globals);
  const wrapped = `(async () => {\n${body}\n})()`;
  const result = await vm.runInContext(wrapped, context, { timeout: 2000 });
  return normalizeTrace(result, runtime.calls);
}

export async function runWorkflowConformance(input, { hosts = null, fixtures = {} } = {}) {
  const spec = validateWorkflow(input);
  const selected = (Array.isArray(hosts) && hosts.length ? hosts : supportedWorkflowCompilerHosts())
    .map((host) => String(host).trim().toLowerCase())
    .filter(Boolean);
  if (!selected.length) {
    const err = new Error('at least one workflow compiler host is required');
    err.code = 'BAD_ARGS';
    throw err;
  }

  const requiredFeatures = workflowFeatures(spec);
  const results = [];
  let baseline = null;
  for (const host of selected) {
    const info = hostWorkflowInfo(host);
    const missing = missingWorkflowFeatures(spec, info.features);
    const matrix = {
      host,
      mode: info.mode,
      format: info.format,
      requiredFeatures,
      missingFeatures: missing,
      fallback: missing.length ? 'portable-dag' : null,
    };
    if (missing.length) {
      results.push({ host, status: 'unsupported', matrix, error: `missing features: ${missing.join(', ')}` });
      continue;
    }
    try {
      const content = compileWorkflow(host, spec);
      const trace = await executeCompiledWorkflow(host, content, spec, fixtures);
      if (baseline && JSON.stringify(trace) !== JSON.stringify(baseline)) {
        results.push({ host, status: 'failed', matrix, trace, error: 'trace differs from baseline', baseline });
      } else {
        if (!baseline) baseline = trace;
        results.push({ host, status: 'passed', matrix, trace, artifact: { bytes: Buffer.byteLength(content), sha256: hashText(content) } });
      }
    } catch (cause) {
      results.push({ host, status: 'failed', matrix, error: cause.message, code: cause.code || null });
    }
  }

  const passed = results.filter((item) => item.status === 'passed').length;
  const failed = results.filter((item) => item.status === 'failed').length;
  const unsupported = results.filter((item) => item.status === 'unsupported').length;
  return {
    ok: passed > 0 && failed === 0,
    workflow: spec.name || 'unnamed-workflow',
    requiredFeatures,
    summary: { passed, failed, unsupported },
    hosts: results,
  };
}
