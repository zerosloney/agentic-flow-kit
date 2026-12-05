import { matchPathGlob } from '../../governance/agent-gateway.mjs';

// H3：win32/darwin 文件系统大小写不敏感，路径比对折叠为小写；linux 保持精确匹配。
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const foldPath = (p) => (CASE_INSENSITIVE_FS ? p.toLowerCase() : p);

function normalizeScopePattern(raw) {
  const norm = String(raw || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  return foldPath(norm);
}

function hasGlobMeta(seg) {
  return /[*?\[{]/.test(seg);
}

function extractStaticPrefix(pattern) {
  const norm = normalizeScopePattern(pattern);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  const staticParts = [];
  for (const part of parts) {
    if (hasGlobMeta(part)) break;
    staticParts.push(part);
  }
  return staticParts.join('/');
}

/**
 * 判定两组 writeScope 声明（文件路径或 glob）是否存在并发写入冲突可能。
 */
export function scopesMayOverlap(scopeA, scopeB) {
  if (!Array.isArray(scopeA) || !Array.isArray(scopeB) || scopeA.length === 0 || scopeB.length === 0) {
    return false;
  }
  for (const rawA of scopeA) {
    const a = normalizeScopePattern(rawA);
    if (!a) continue;
    const prefixA = extractStaticPrefix(a);
    for (const rawB of scopeB) {
      const b = normalizeScopePattern(rawB);
      if (!b) continue;
      if (a === b) return true;
      const prefixB = extractStaticPrefix(b);
      // 根级通配模式（如 **/*.ts）静态前缀为空，视作可能命中任意目录
      if (!prefixA || !prefixB) return true;
      if (prefixA === prefixB) return true;
      if (prefixA.startsWith(`${prefixB}/`) || prefixB.startsWith(`${prefixA}/`)) return true;
      if (!hasGlobMeta(b) && matchPathGlob(a, b)) return true;
      if (!hasGlobMeta(a) && matchPathGlob(b, a)) return true;
    }
  }
  return false;
}

function collectAncestors(nodeId, predecessorsMap, memo) {
  if (memo.has(nodeId)) return memo.get(nodeId);
  const ancestors = new Set();
  const preds = predecessorsMap?.get(nodeId) || [];
  for (const pid of preds) {
    ancestors.add(pid);
    for (const up of collectAncestors(pid, predecessorsMap, memo)) {
      ancestors.add(up);
    }
  }
  memo.set(nodeId, ancestors);
  return ancestors;
}

/**
 * 静态扫描 DAG 中所有可能并发执行且声明 writeScope 存在交集的节点对。
 */
export function detectWriteScopeConflicts(dag) {
  const nodes = Array.isArray(dag?.nodes) ? dag.nodes : [];
  const predecessorsMap = dag?.predecessorsMap || new Map();
  const memo = new Map();
  const scopedNodes = nodes.filter((n) => Array.isArray(n?.writeScope) && n.writeScope.length > 0);
  const conflicts = [];

  for (let i = 0; i < scopedNodes.length; i += 1) {
    const u = scopedNodes[i];
    const ancU = collectAncestors(u.id, predecessorsMap, memo);
    for (let j = i + 1; j < scopedNodes.length; j += 1) {
      const v = scopedNodes[j];
      const ancV = collectAncestors(v.id, predecessorsMap, memo);
      // 若两者存在拓扑先后依赖关系，则不会并发执行
      if (ancU.has(v.id) || ancV.has(u.id)) continue;
      if (scopesMayOverlap(u.writeScope, v.writeScope)) {
        conflicts.push({
          nodes: [u.id, v.id],
          scopesA: [...u.writeScope],
          scopesB: [...v.writeScope],
        });
      }
    }
  }

  return conflicts;
}
