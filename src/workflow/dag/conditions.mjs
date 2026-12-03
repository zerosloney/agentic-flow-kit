import { isObject } from '../../kernel/is-object.mjs';
import { matchPathGlob } from '../../governance/agent-gateway.mjs';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_WHEN_KEYS = new Set(['always', 'outputs', 'changedFiles', 'any', 'all', 'not']);
const ALLOWED_OUTPUTS_KEYS = new Set(['node', 'path', 'equals', 'notEquals', 'exists', 'truthy', 'in']);

function invalidDagDef(message) {
  const err = new Error(message);
  err.code = 'INVALID_DAG_DEFINITION';
  return err;
}

/**
 * 安全按点分路径取值，拦截原型链保留段。
 */
export function getDotPath(obj, dotPath) {
  if (obj === null || obj === undefined || typeof dotPath !== 'string' || !dotPath.trim()) {
    return undefined;
  }
  const segments = dotPath.split('.').map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return undefined;
  let cur = obj;
  for (const seg of segments) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return undefined;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
      cur = cur[seg];
    }
  }
  return cur;
}

/**
 * 校验节点 `when` 条件表达式规格，非法时抛 `INVALID_DAG_DEFINITION`。
 */
export function validateWhenSpec(when, nodeId, nodeMap = null) {
  if (!isObject(when)) {
    throw invalidDagDef(`DAG node '${nodeId}' when condition must be a JSON object`);
  }
  const keys = Object.keys(when);
  if (keys.length === 0) {
    throw invalidDagDef(`DAG node '${nodeId}' when condition must not be empty`);
  }
  for (const k of keys) {
    if (!ALLOWED_WHEN_KEYS.has(k)) {
      throw invalidDagDef(`DAG node '${nodeId}' when condition has unsupported key '${k}'`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(when, 'always') && typeof when.always !== 'boolean') {
    throw invalidDagDef(`DAG node '${nodeId}' when.always must be a boolean`);
  }

  if (Object.prototype.hasOwnProperty.call(when, 'outputs')) {
    const out = when.outputs;
    if (!isObject(out)) {
      throw invalidDagDef(`DAG node '${nodeId}' when.outputs must be a JSON object`);
    }
    for (const okKey of Object.keys(out)) {
      if (!ALLOWED_OUTPUTS_KEYS.has(okKey)) {
        throw invalidDagDef(`DAG node '${nodeId}' when.outputs has unsupported key '${okKey}'`);
      }
    }
    if (typeof out.node !== 'string' || !out.node.trim()) {
      throw invalidDagDef(`DAG node '${nodeId}' when.outputs.node must be a non-empty string`);
    }
    const targetId = out.node.trim();
    if (targetId === nodeId) {
      throw invalidDagDef(`DAG node '${nodeId}' when.outputs.node cannot reference itself`);
    }
    if (nodeMap && !nodeMap.has(targetId)) {
      throw invalidDagDef(`DAG node '${nodeId}' when.outputs.node references undefined node '${targetId}'`);
    }
    if (typeof out.path !== 'string' || !out.path.trim()) {
      throw invalidDagDef(`DAG node '${nodeId}' when.outputs.path must be a non-empty string`);
    }
    if (Object.prototype.hasOwnProperty.call(out, 'in') && !Array.isArray(out.in)) {
      throw invalidDagDef(`DAG node '${nodeId}' when.outputs.in must be an array`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(when, 'changedFiles')) {
    const cf = when.changedFiles;
    const globs = typeof cf === 'string' ? [cf] : (Array.isArray(cf) ? cf : null);
    if (!globs || globs.length === 0 || globs.some((g) => typeof g !== 'string' || !g.trim())) {
      throw invalidDagDef(`DAG node '${nodeId}' when.changedFiles must be a non-empty string or array of strings`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(when, 'any')) {
    if (!Array.isArray(when.any) || when.any.length === 0) {
      throw invalidDagDef(`DAG node '${nodeId}' when.any must be a non-empty array`);
    }
    for (const sub of when.any) validateWhenSpec(sub, nodeId, nodeMap);
  }

  if (Object.prototype.hasOwnProperty.call(when, 'all')) {
    if (!Array.isArray(when.all) || when.all.length === 0) {
      throw invalidDagDef(`DAG node '${nodeId}' when.all must be a non-empty array`);
    }
    for (const sub of when.all) validateWhenSpec(sub, nodeId, nodeMap);
  }

  if (Object.prototype.hasOwnProperty.call(when, 'not')) {
    validateWhenSpec(when.not, nodeId, nodeMap);
  }

  return when;
}

function collectEffectiveChangedFiles(nodeStates, node) {
  const files = new Set();
  const preds = Array.isArray(node?.dependsOn) ? node.dependsOn : [];
  if (preds.length > 0) {
    for (const pid of preds) {
      const st = nodeStates?.get(pid);
      if (st?.status === 'COMPLETED' && Array.isArray(st.touchedFiles)) {
        for (const f of st.touchedFiles) files.add(String(f));
      }
    }
  } else if (nodeStates) {
    for (const st of nodeStates.values()) {
      if (st?.status === 'COMPLETED' && Array.isArray(st.touchedFiles)) {
        for (const f of st.touchedFiles) files.add(String(f));
      }
    }
  }
  return [...files];
}

function evaluateOutputsClause(out, nodeStates) {
  const refState = nodeStates?.get(String(out.node).trim());
  const val = getDotPath(refState?.outputs, out.path);
  if (Object.prototype.hasOwnProperty.call(out, 'equals')) {
    const matched = val === out.equals;
    return {
      matched,
      reason: matched
        ? `outputs(${out.node}.${out.path}) === ${JSON.stringify(out.equals)}`
        : `outputs(${out.node}.${out.path}) was ${JSON.stringify(val)}, expected ${JSON.stringify(out.equals)}`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(out, 'notEquals')) {
    const matched = val !== out.notEquals;
    return {
      matched,
      reason: matched
        ? `outputs(${out.node}.${out.path}) !== ${JSON.stringify(out.notEquals)}`
        : `outputs(${out.node}.${out.path}) equaled excluded value ${JSON.stringify(out.notEquals)}`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(out, 'in')) {
    const matched = Array.isArray(out.in) && out.in.includes(val);
    return {
      matched,
      reason: matched
        ? `outputs(${out.node}.${out.path}) matched allowed set`
        : `outputs(${out.node}.${out.path})=${JSON.stringify(val)} not in ${JSON.stringify(out.in)}`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(out, 'exists')) {
    const exists = val !== undefined && val !== null;
    const matched = exists === Boolean(out.exists);
    return {
      matched,
      reason: matched
        ? `outputs(${out.node}.${out.path}) exists=${exists}`
        : `outputs(${out.node}.${out.path}) exists=${exists}, expected ${Boolean(out.exists)}`,
    };
  }
  if (Object.prototype.hasOwnProperty.call(out, 'truthy')) {
    const truthy = Boolean(val);
    const matched = truthy === Boolean(out.truthy);
    return {
      matched,
      reason: matched
        ? `outputs(${out.node}.${out.path}) truthy=${truthy}`
        : `outputs(${out.node}.${out.path}) truthy=${truthy}, expected ${Boolean(out.truthy)}`,
    };
  }
  const matched = Boolean(val);
  return {
    matched,
    reason: matched
      ? `outputs(${out.node}.${out.path}) is truthy`
      : `outputs(${out.node}.${out.path}) is falsy (${JSON.stringify(val)})`,
  };
}

/**
 * 对节点的 `when` 条件进行确定性求值。
 */
export function evaluateNodeCondition(when, { nodeStates, node, changedFiles = null } = {}) {
  if (!when) return { matched: true, reason: 'no condition' };
  const effectiveFiles = Array.isArray(changedFiles)
    ? changedFiles.map(String)
    : collectEffectiveChangedFiles(nodeStates, node);
  const reasons = [];

  if (Object.prototype.hasOwnProperty.call(when, 'always')) {
    if (!when.always) {
      return { matched: false, reason: 'when.always is false' };
    }
    reasons.push('always=true');
  }

  if (Object.prototype.hasOwnProperty.call(when, 'outputs')) {
    const res = evaluateOutputsClause(when.outputs, nodeStates);
    if (!res.matched) return res;
    reasons.push(res.reason);
  }

  if (Object.prototype.hasOwnProperty.call(when, 'changedFiles')) {
    const globs = typeof when.changedFiles === 'string'
      ? [when.changedFiles]
      : when.changedFiles;
    const matchedFile = effectiveFiles.find((f) => globs.some((g) => matchPathGlob(g, f)));
    if (!matchedFile) {
      return {
        matched: false,
        reason: `No changedFiles matched [${globs.join(', ')}]`,
      };
    }
    reasons.push(`changedFiles matched '${matchedFile}'`);
  }

  if (Object.prototype.hasOwnProperty.call(when, 'any')) {
    const subResults = when.any.map((sub) => evaluateNodeCondition(sub, { nodeStates, node, changedFiles: effectiveFiles }));
    const hit = subResults.find((r) => r.matched);
    if (!hit) {
      return {
        matched: false,
        reason: `None of when.any matched (${subResults.map((r) => r.reason).join('; ')})`,
      };
    }
    reasons.push(`any(${hit.reason})`);
  }

  if (Object.prototype.hasOwnProperty.call(when, 'all')) {
    for (const sub of when.all) {
      const res = evaluateNodeCondition(sub, { nodeStates, node, changedFiles: effectiveFiles });
      if (!res.matched) {
        return { matched: false, reason: `when.all failed: ${res.reason}` };
      }
    }
    reasons.push('all matched');
  }

  if (Object.prototype.hasOwnProperty.call(when, 'not')) {
    const sub = evaluateNodeCondition(when.not, { nodeStates, node, changedFiles: effectiveFiles });
    if (sub.matched) {
      return { matched: false, reason: `when.not negated matched condition (${sub.reason})` };
    }
    reasons.push(`not(${sub.reason})`);
  }

  return { matched: true, reason: reasons.join(' && ') || 'matched' };
}
