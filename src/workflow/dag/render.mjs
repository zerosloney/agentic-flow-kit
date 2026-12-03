// 拓扑图可视化渲染（ASCII 字符画 / Mermaid 图表）

import { DEFAULT_GRAPH_LABELS } from './constants.mjs';

/**
 * 终端 ASCII 拓扑图生成
 */
export function renderAsciiGraph(dag, labels = {}) {
  const L = {
    concurrency: labels?.concurrency ?? DEFAULT_GRAPH_LABELS.concurrency,
    topoOrder: labels?.topoOrder ?? DEFAULT_GRAPH_LABELS.topoOrder,
    topoGraph: labels?.topoGraph ?? DEFAULT_GRAPH_LABELS.topoGraph,
    role: labels?.role ?? DEFAULT_GRAPH_LABELS.role,
    model: labels?.model ?? DEFAULT_GRAPH_LABELS.model,
    action: labels?.action ?? DEFAULT_GRAPH_LABELS.action,
    deps: labels?.deps ?? DEFAULT_GRAPH_LABELS.deps,
    triggers: labels?.triggers ?? DEFAULT_GRAPH_LABELS.triggers,
    root: labels?.root ?? DEFAULT_GRAPH_LABELS.root,
    end: labels?.end ?? DEFAULT_GRAPH_LABELS.end,
    verified: labels?.verified ?? DEFAULT_GRAPH_LABELS.verified,
  };

  const lines = [];
  lines.push(`┌── DAG: ${dag.name} (v${dag.version}) [${L.concurrency}: ${dag.maxConcurrency}]`);
  if (dag.description) lines.push(`│   ${dag.description}`);
  lines.push(`├── ${L.topoOrder}: ${dag.topologicalOrder.join(' ➔ ')}`);
  lines.push(`├── ${L.topoGraph}:`);

  for (const id of dag.topologicalOrder) {
    const node = dag.nodeMap.get(id);
    const preds = dag.predecessorsMap.get(id) || [];
    const children = Array.from(dag.adjacencyList.get(id) || []);

    const depStr = preds.length > 0 ? `${L.deps}: [${preds.join(', ')}]` : L.root;
    const outStr = children.length > 0 ? `➔ ${L.triggers}: [${children.join(', ')}]` : `➔ ${L.end}`;
    const roleStr = `[${L.role}: ${node.role}${node.model ? ` | ${L.model}: ${node.model}` : ''}]`;
    const approverStr = node.action === 'human-approval' && node.approval?.requiredApprover
      ? ` [approver: ${node.approval.requiredApprover}]`
      : '';
    const whenStr = node.when ? ' [when]' : '';
    const fanOutStr = node.fanOut ? ` [fan-out: ${node.fanOut.from}.${node.fanOut.path}]` : '';
    const scopeStr = node.writeScope?.length ? ` [writeScope: ${node.writeScope.join(', ')}]` : '';
    const actionStr = `(${L.action}: ${node.action})${approverStr}${whenStr}${fanOutStr}${scopeStr}`;

    lines.push(`│   • [${node.id}] ${node.title} ${roleStr} ${actionStr}`);
    lines.push(`│     ├── ${depStr}`);
    lines.push(`│     └── ${outStr}`);
  }
  lines.push(`└── ${L.verified}`);
  return lines.join('\n');
}

/**
 * Mermaid 流程图代码生成
 */
export function renderMermaidGraph(dag, labels = {}) {
  const escapeLabel = (text) => String(text ?? '').replace(/"/g, '&quot;');
  const lines = [];
  lines.push('flowchart TD');
  lines.push(`    subgraph DAG_${dag.name.replace(/[^a-zA-Z0-9_]/g, '_')} ["${escapeLabel(dag.name)} (v${escapeLabel(dag.version)})"]`);

  for (const node of dag.nodes) {
    const title = escapeLabel(node.title);
    const role = escapeLabel(node.role);
    const model = node.model ? escapeLabel(node.model) : null;
    const extras = [
      node.when ? 'when' : null,
      node.fanOut ? `fan-out:${escapeLabel(node.fanOut.path)}` : null,
    ].filter(Boolean);
    const extraLine = extras.length > 0 ? `<br/><small>[${extras.join(' | ')}]</small>` : '';
    const label = `${title}<br/><i>${role}${model ? ` (${model})` : ''}</i>${extraLine}`;
    if (node.action === 'human-approval') {
      lines.push(`        ${node.id}{{"${label}"}}`);
    } else {
      lines.push(`        ${node.id}["${label}"]`);
    }
  }

  for (const [depId, children] of dag.adjacencyList.entries()) {
    for (const childId of children) {
      lines.push(`        ${depId} --> ${childId}`);
    }
  }

  lines.push('    end');
  return lines.join('\n');
}
