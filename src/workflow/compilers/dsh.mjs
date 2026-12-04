import { validateWorkflow, assertWorkflowSupported } from '../ir.mjs';
import { hostWorkflowInfo } from '../../hosts/registry.mjs';
import { quote, safeIdentifier, conditionExpression, topologicalLevels } from './common.mjs';

function hasChangedFilesCondition(when) {
  if (!when || typeof when !== 'object') return false;
  if (Array.isArray(when.changedFiles)) return true;
  return [...(when.any || []), ...(when.all || [])].some(hasChangedFilesCondition) || Boolean(when.not && hasChangedFilesCondition(when.not));
}

function slugify(value) {
  const slug = String(value || 'workflow').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'workflow';
}

function promptFor(node) {
  const instruction = node.instruction || node.title || `Execute workflow node '${node.id}'.`;
  const deps = node.dependsOn?.length ? `\nUpstream node outputs: ${JSON.stringify(node.dependsOn)}` : '';
  return `${instruction}${deps}\nRead .agents/roles/${node.role || 'implementer'}.md when present. Return only the requested result.`;
}

function agentOptions(node, label) {
  const labelValue = label.startsWith('`') ? label : quote(label);
  const options = [`label: ${labelValue}`, `phase: ${quote(node.title || node.id)}`];
  if (node.outputSchema) options.push(`schema: ${JSON.stringify(node.outputSchema)}`);
  if (node.model) options.push(`model: ${quote(node.model)}`);
  return `{ ${options.join(', ')} }`;
}

function renderAgent(node, { item = null, label = `${safeIdentifier(node.role || 'worker')}_${safeIdentifier(node.id)}`, awaitResult = true } = {}) {
  const prompt = quote(promptFor(node)) + (item ? ` + "\\nAssigned item: " + JSON.stringify(${item})` : '');
  return `${awaitResult ? 'await ' : ''}agent(${prompt}, ${agentOptions(node, label)})`;
}

function renderFanOut(node, maxConcurrency) {
  const fan = node.fanOut;
  const limit = Math.max(1, Math.min(Number(maxConcurrency) || 4, fan.maxItems ?? 16));
  return `const __items = getPath(state[${quote(fan.from)}], ${quote(fan.path)});
if (!Array.isArray(__items)) throw new Error(${quote(`Fan-out source '${fan.from}.${fan.path}' is not an array`)});
if (__items.length > ${fan.maxItems ?? 16}) throw new Error(${quote(`Fan-out source exceeded maxItems=${fan.maxItems ?? 16}`)});
${fan.emptyBehavior === 'fail' ? `if (__items.length === 0) throw new Error(${quote(`Fan-out source '${fan.from}.${fan.path}' is empty`)});` : ''}
const __results = [];
for (let __offset = 0; __offset < __items.length; __offset += ${limit}) {
  const __batch = __items.slice(__offset, __offset + ${limit});
  const __batchResults = await parallel(__batch.map((item, index) => () => ${renderAgent(node, { item: 'item', label: `\`${node.id}:\${__offset + index + 1}\``, awaitResult: false })}));
  __results.push(...__batchResults.filter((value) => value !== null));
}
state[${quote(node.id)}] = __results;`;
}

function renderNode(node, maxConcurrency) {
  const noop = node.action === 'noop' || (!node.action && !node.instruction);
  if (noop) return `state[${quote(node.id)}] = { status: "completed" };`;
  if (node.fanOut) return renderFanOut(node, maxConcurrency);
  return `state[${quote(node.id)}] = ${renderAgent(node)};`;
}

function wrapCondition(node, body) {
  if (!node.when) return body;
  return `if (${conditionExpression(node.when)}) {\n${body}\n} else {\n  state[${quote(node.id)}] = { skipped: true };\n}`;
}

export function compileDshWorkflow(input) {
  const spec = validateWorkflow(input);
  const capability = hostWorkflowInfo('dsh');
  assertWorkflowSupported(spec, capability.features, 'dsh');
  for (const node of spec.nodes) {
    if (hasChangedFilesCondition(node.when)) {
      const err = new Error(`DSH native workflows cannot evaluate changedFiles conditions at node '${node.id}'; use the portable DAG engine`);
      err.code = 'DSH_CONDITION_UNSUPPORTED';
      throw err;
    }
  }

  const nodeMap = new Map(spec.nodes.map((node) => [node.id, node]));
  const lines = [
    'const state = {};',
    `function getPath(value, dotPath) {
  let current = value;
  for (const segment of dotPath.split('.').filter(Boolean)) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = current[segment];
  }
  return current;
}`,
  ];

  for (const group of topologicalLevels(nodeMap)) {
    if (group.length === 1) {
      const node = group[0];
      lines.push(`// node: ${node.id}`);
      lines.push(wrapCondition(node, renderNode(node, spec.maxConcurrency)));
      continue;
    }
    const tasks = group.map((node) => `async () => {\n// node: ${node.id}\n${wrapCondition(node, renderNode(node, spec.maxConcurrency))}\n}`);
    lines.push(`await parallel([\n${tasks.join(',\n')}\n]);`);
  }

  lines.push(`return { workflow: ${quote(spec.name || 'unnamed')}, status: "completed", nodes: state };`);
  return `${JSON.stringify({
    meta: {
      name: slugify(spec.name || 'workflow'),
      description: spec.description || 'Compiled by agentic-flow-kit',
      whenToUse: 'Generated by flow-kit workflow compile --host dsh.',
    },
    script: `${lines.join('\n\n')}\n`,
  }, null, 2)}\n`;
}
