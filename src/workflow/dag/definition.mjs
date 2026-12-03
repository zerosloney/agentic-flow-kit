// 声明式 DAG 图拓扑解析、完整性校验、Kahn 拓扑排序与循环依赖检测

import { SAFE_ID_RE } from './constants.mjs';

export function validateRunId(runId) {
  if (typeof runId !== 'string' || !SAFE_ID_RE.test(runId)) {
    const err = new Error(`Invalid DAG runId '${runId}': must match ${SAFE_ID_RE}`);
    err.code = 'INVALID_RUN_ID';
    throw err;
  }
}

/**
 * 拓扑图校验与环路检测（基于 DFS 寻找具体环路链）
 */
function findCyclePath(nodesMap, predecessorsMap) {
  const visited = new Set();
  const recursionStack = [];
  const inStack = new Set();

  function dfs(u) {
    visited.add(u);
    inStack.add(u);
    recursionStack.push(u);

    const preds = predecessorsMap.get(u) || [];
    for (const v of preds) {
      if (!visited.has(v)) {
        const found = dfs(v);
        if (found) return found;
      } else if (inStack.has(v)) {
        const cycleStartIndex = recursionStack.indexOf(v);
        return [...recursionStack.slice(cycleStartIndex), v];
      }
    }

    recursionStack.pop();
    inStack.delete(u);
    return null;
  }

  for (const nodeId of nodesMap.keys()) {
    if (!visited.has(nodeId)) {
      const cycle = dfs(nodeId);
      if (cycle) return cycle;
    }
  }
  return null;
}

/**
 * 解析并验证 DAG 拓扑定义
 */
export function parseDag(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    const err = new Error('DAG definition must be a valid JSON object');
    err.code = 'INVALID_DAG_DEFINITION';
    throw err;
  }

  const name = String(definition.name || 'unnamed-pipeline').trim();
  const version = String(definition.version || '1.0.0').trim();
  const description = String(definition.description || '').trim();
  const maxConcurrency = Math.max(1, Number(definition.maxConcurrency) || 4);
  const defaultRole = String(definition.defaultRole || 'orchestrator').trim();

  const rawNodes = Array.isArray(definition.nodes) ? definition.nodes : [];
  if (rawNodes.length === 0) {
    const err = new Error(`DAG '${name}' contains no nodes`);
    err.code = 'EMPTY_DAG';
    throw err;
  }

  const nodeMap = new Map();
  const inDegreeMap = new Map();
  const predecessorsMap = new Map();
  const adjacencyList = new Map();

  for (const raw of rawNodes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const err = new Error('DAG node must be a valid object with a non-empty string id');
      err.code = 'INVALID_NODE_ID';
      throw err;
    }
    if (typeof raw.id !== 'string') {
      const err = new Error('DAG node must specify a non-empty string id');
      err.code = 'INVALID_NODE_ID';
      throw err;
    }
    const id = raw.id.trim();
    if (!id || !SAFE_ID_RE.test(id)) {
      const err = new Error(`Invalid DAG node ID '${raw.id}': must match ${SAFE_ID_RE}`);
      err.code = 'INVALID_NODE_ID';
      throw err;
    }
    if (nodeMap.has(id)) {
      const err = new Error(`Duplicate node ID '${id}' detected in DAG '${name}'`);
      err.code = 'DUPLICATE_NODE_ID';
      throw err;
    }

    const role = String(raw.role || defaultRole).toLowerCase().trim();
    const dependsOn = Array.isArray(raw.dependsOn)
      ? Array.from(new Set(raw.dependsOn.map((d) => String(d).trim()).filter(Boolean)))
      : [];

    const rawMaxAttempts = raw.retry?.maxAttempts;
    const parsedMaxAttempts = rawMaxAttempts === undefined || rawMaxAttempts === null || rawMaxAttempts === ''
      ? 0
      : Number(rawMaxAttempts);
    const rawBackoffMs = raw.retry?.backoffMs;
    const parsedBackoffMs = rawBackoffMs === undefined || rawBackoffMs === null || rawBackoffMs === ''
      ? 500
      : Number(rawBackoffMs);

    const rawAction = String(raw.action || 'noop').trim();
    if (raw.executor !== undefined && raw.executor !== null) {
      if (typeof raw.executor !== 'string' || !raw.executor.trim()) {
        const err = new Error(`DAG node '${id}' executor must be a non-empty string`);
        err.code = 'INVALID_DAG_DEFINITION';
        throw err;
      }
    }
    if (raw.approval !== undefined && raw.approval !== null) {
      if (typeof raw.approval !== 'object' || Array.isArray(raw.approval)) {
        const err = new Error(`DAG node '${id}' approval must be a JSON object`);
        err.code = 'INVALID_DAG_DEFINITION';
        throw err;
      }
    }

    const title = String(raw.title || id).trim();
    const description = raw.description ? String(raw.description).trim() : null;
    const normalizedApproval = raw.approval
      ? {
          prompt: raw.approval.prompt ? String(raw.approval.prompt).trim() : (description || title),
          requiredApprover: raw.approval.requiredApprover ? String(raw.approval.requiredApprover).trim() : null,
          artifacts: Array.isArray(raw.approval.artifacts)
            ? raw.approval.artifacts.map((a) => String(a).trim()).filter(Boolean)
            : [],
        }
      : (rawAction === 'human-approval'
          ? { prompt: description || title, requiredApprover: null, artifacts: [] }
          : null);

    const node = {
      id,
      role,
      title,
      description,
      action: rawAction,
      command: raw.command ? String(raw.command).trim() : null,
      model: raw.model ? String(raw.model).trim() : null,
      executor: raw.executor ? String(raw.executor).trim() : null,
      approval: normalizedApproval,
      isolation: raw.isolation ? String(raw.isolation).toLowerCase().trim() : null,
      gate: raw.gate && typeof raw.gate === 'object' && !Array.isArray(raw.gate)
        ? {
            inProcess: raw.gate.inProcess !== false,
            strict: Boolean(raw.gate.strict),
            ...(Array.isArray(raw.gate.probes)
              ? { probes: raw.gate.probes.map((p) => String(p).trim()).filter(Boolean) }
              : {}),
            ...(Array.isArray(raw.gate.rules)
              ? { rules: raw.gate.rules.map((r) => String(r).trim()).filter(Boolean) }
              : {}),
          }
        : null,
      retry: {
        maxAttempts: Number.isFinite(parsedMaxAttempts) ? Math.max(0, Math.floor(parsedMaxAttempts)) : 0,
        backoffMs: Number.isFinite(parsedBackoffMs) ? Math.max(0, parsedBackoffMs) : 500,
      },
      dependsOn,
    };

    nodeMap.set(id, node);
    predecessorsMap.set(id, [...dependsOn]);
    inDegreeMap.set(id, dependsOn.length);
    adjacencyList.set(id, new Set());
  }

  for (const [id, deps] of predecessorsMap.entries()) {
    for (const depId of deps) {
      if (!nodeMap.has(depId)) {
        const err = new Error(`Node '${id}' depends on undefined node '${depId}'`);
        err.code = 'UNDEFINED_DEPENDENCY';
        throw err;
      }
      adjacencyList.get(depId).add(id);
    }
  }

  const queue = [];
  const workingInDegree = new Map(inDegreeMap);
  for (const [id, deg] of workingInDegree.entries()) {
    if (deg === 0) queue.push(id);
  }

  const topologicalOrder = [];
  while (queue.length > 0) {
    const u = queue.shift();
    topologicalOrder.push(u);

    const children = adjacencyList.get(u) || new Set();
    for (const v of children) {
      const curDeg = workingInDegree.get(v) - 1;
      workingInDegree.set(v, curDeg);
      if (curDeg === 0) {
        queue.push(v);
      }
    }
  }

  if (topologicalOrder.length < nodeMap.size) {
    const cycle = findCyclePath(nodeMap, predecessorsMap);
    const cycleStr = cycle ? cycle.join(' -> ') : 'unknown loop';
    const err = new Error(`Circular dependency detected in DAG '${name}': ${cycleStr}`);
    err.code = 'CIRCULAR_DEPENDENCY';
    err.cycle = cycle;
    throw err;
  }

  return {
    name,
    version,
    description,
    maxConcurrency,
    defaultRole,
    nodes: Array.from(nodeMap.values()),
    nodeMap,
    inDegreeMap,
    predecessorsMap,
    adjacencyList,
    topologicalOrder,
  };
}
