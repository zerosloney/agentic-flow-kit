import { validateWorkflow, assertWorkflowSupported } from '../ir.mjs';
import { hostWorkflowInfo } from '../../hosts/registry.mjs';
import {
  quote,
  safeIdentifier,
  tokenizeCommand,
  tsType,
  conditionExpression,
  compilerHelpers,
  topologicalLevels,
} from './common.mjs';

function outputTypeName(nodeId) {
  return `${safeIdentifier(nodeId)}_Output`;
}

function renderOutputInterfaces(spec) {
  const lines = [];
  for (const node of spec.nodes) {
    if (!node.outputSchema) continue;
    if (node.outputSchema.type !== 'object') {
      const err = new Error(`ZCode typed results require an object outputSchema at node '${node.id}'`);
      err.code = 'ZCODE_OUTPUT_SCHEMA_UNSUPPORTED';
      throw err;
    }
    lines.push(`interface ${outputTypeName(node.id)} ${tsType(node.outputSchema)}`);
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

function agentPrompt(node) {
  const instruction = node.instruction || node.title || `Execute workflow node '${node.id}'.`;
  const deps = node.dependsOn?.length ? `\nUpstream node outputs: ${JSON.stringify(node.dependsOn)}` : '';
  return `${instruction}${deps}\nRead .agents/roles/${node.role || 'implementer'}.md when present. Return only the requested structured result.`;
}

function renderAgentCall(node, { fanOut = false } = {}) {
  const name = `${safeIdentifier(node.role || 'worker')}_${safeIdentifier(node.id)}`;
  const persona = [];
  persona.push(`system: ${quote(`You are the ${node.role || 'worker'} role in workflow '${node.id}'.`)}`);
  if (node.model) persona.push(`model: ${quote(node.model)}`);
  const type = node.outputSchema ? outputTypeName(node.id) : 'unknown';
  const prompt = quote(agentPrompt(node));
  if (!fanOut) {
    return `state[${quote(node.id)}] = await agent(${quote(name)}, { ${persona.join(', ')} }).ask<${type}>(${prompt});`;
  }
  return `state[${quote(node.id)}] = await Promise.all(__items.map(async (item, index) => {
  const itemPrompt = ${prompt} + "\\nFan-out item " + (index + 1) + "/" + __items.length + ": " + JSON.stringify(item);
  return agent(${quote(name)}, { ${persona.join(', ')} }).ask<${type}>(itemPrompt);
}));`;
}

function renderFanOut(node, body) {
  const fan = node.fanOut;
  const empty = fan.emptyBehavior || 'skip';
  return `const __items = getPath(state[${quote(fan.from)}], ${quote(fan.path)});
if (!Array.isArray(__items)) throw new Error(${quote(`Fan-out source '${fan.from}.${fan.path}' is not an array`)});
if (__items.length > ${fan.maxItems ?? 16}) throw new Error(${quote(`Fan-out source exceeded maxItems=${fan.maxItems ?? 16}`)});
${empty === 'fail' ? `if (__items.length === 0) throw new Error(${quote(`Fan-out source '${fan.from}.${fan.path}' is empty`)});` : ''}
${body}`;
}

function renderCommand(node) {
  const [command, args] = tokenizeCommand(node.command, node.args);
  const options = node.timeout ? `, { timeoutMs: ${node.timeout} }` : '';
  return `const __commandResult = await world.run(${quote(command)}, ${JSON.stringify(args)}${options});
if (__commandResult.exitCode !== 0) {
  throw new Error(${quote(`Command failed at node '${node.id}'`)} + ": " + __commandResult.stderr);
}
state[${quote(node.id)}] = __commandResult;`;
}

function renderArtifacts(node) {
  if (!node.artifacts?.length) return '';
  return node.artifacts.map((artifact, index) => {
    const id = `${safeIdentifier(node.id)}_artifact_${index}`;
    const options = [`title: ${quote(artifact.path.split('/').pop() || artifact.path)}`];
    if (artifact.required) options.push('primary: true');
    return `await artifact.file(${quote(id)}, ${quote(artifact.path)}, { ${options.join(', ')} });`;
  }).join('\n');
}

function renderNode(node) {
  const body = [];
  const noop = node.action === 'noop' || !node.action;
  if (!noop) body.push(`phase(${quote(node.title || node.id)});`);
  if (node.fanOut) {
    body.push(renderFanOut(node, renderAgentCall(node, { fanOut: true })));
  } else if (node.action === 'run-script') {
    body.push(renderCommand(node));
  } else if (node.action === 'human-approval') {
    body.push(`throw new Error(${quote(`Node '${node.id}' requires portable-engine approval`)});`);
  } else if (node.action === 'noop' || !node.action) {
    body.push(`state[${quote(node.id)}] = { status: "completed" };`);
  } else {
    body.push(renderAgentCall(node));
  }
  const artifacts = renderArtifacts(node);
  if (artifacts) body.push(artifacts);
  const rendered = body.join('\n');
  if (!node.when) return rendered;
  return `if (${conditionExpression(node.when)}) {\n${rendered}\n} else {\n  state[${quote(node.id)}] = { skipped: true };\n}`;
}

export function compileZCodeWorkflow(input) {
  const spec = validateWorkflow(input);
  const capability = hostWorkflowInfo('zcode');
  assertWorkflowSupported(spec, capability.features, 'zcode');
  const nodeMap = new Map(spec.nodes.map((node) => [node.id, node]));
  const description = String(
    spec.description || `Compiled workflow '${spec.name || 'unnamed'}' from agentic-flow-kit IR.`,
  )
    .replace(/[\r\n]+/g, ' ')
    .replace(/\*\//g, '* /');
  const lines = [
    `/* zcode-workflow`,
    `description: ${description}`,
    `whenToUse: Generated by flow-kit workflow compile --host zcode.`,
    `*/`,
    renderOutputInterfaces(spec).trimEnd(),
    compilerHelpers().trimEnd(),
    'const state: Record<string, unknown> = {};',
  ].filter(Boolean);

  for (const group of topologicalLevels(nodeMap)) {
    for (const node of group) {
      lines.push(`// node: ${node.id}`);
      lines.push(renderNode(node));
    }
  }

  lines.push(`return { workflow: ${quote(spec.name || 'unnamed')}, status: "completed", nodes: state };`);
  return `${lines.join('\n\n')}\n`;
}
