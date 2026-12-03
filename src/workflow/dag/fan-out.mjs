import { isObject } from '../../kernel/is-object.mjs';
import { getDotPath } from './conditions.mjs';

export const DEFAULT_FANOUT_MAX_ITEMS = 16;
export const HARD_FANOUT_MAX_ITEMS = 64;

const ALLOWED_FANOUT_KEYS = new Set(['from', 'path', 'maxItems', 'emptyBehavior']);

function invalidDagDef(message) {
  const err = new Error(message);
  err.code = 'INVALID_DAG_DEFINITION';
  return err;
}

/**
 * 校验并规范化节点的动态 `fanOut` 配置。
 */
export function validateFanOutSpec(fanOut, nodeId, nodeMap = null, dependsOn = null) {
  if (!isObject(fanOut)) {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut must be a JSON object`);
  }
  for (const key of Object.keys(fanOut)) {
    if (!ALLOWED_FANOUT_KEYS.has(key)) {
      throw invalidDagDef(`DAG node '${nodeId}' fanOut has unsupported key '${key}'`);
    }
  }
  if (typeof fanOut.from !== 'string' || !fanOut.from.trim()) {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut.from must be a non-empty string`);
  }
  const fromId = fanOut.from.trim();
  if (fromId === nodeId) {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut.from cannot reference itself`);
  }
  if (nodeMap && !nodeMap.has(fromId)) {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut.from references undefined node '${fromId}'`);
  }
  if (Array.isArray(dependsOn) && !dependsOn.includes(fromId)) {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut.from '${fromId}' must be listed in dependsOn`);
  }
  if (typeof fanOut.path !== 'string' || !fanOut.path.trim()) {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut.path must be a non-empty string`);
  }

  let maxItems = DEFAULT_FANOUT_MAX_ITEMS;
  if (fanOut.maxItems !== undefined && fanOut.maxItems !== null) {
    const parsed = Number(fanOut.maxItems);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > HARD_FANOUT_MAX_ITEMS) {
      throw invalidDagDef(`DAG node '${nodeId}' fanOut.maxItems must be an integer between 1 and ${HARD_FANOUT_MAX_ITEMS}`);
    }
    maxItems = parsed;
  }

  const emptyBehavior = fanOut.emptyBehavior === undefined || fanOut.emptyBehavior === null
    ? 'skip'
    : String(fanOut.emptyBehavior).trim().toLowerCase();
  if (emptyBehavior !== 'skip' && emptyBehavior !== 'fail') {
    throw invalidDagDef(`DAG node '${nodeId}' fanOut.emptyBehavior must be 'skip' or 'fail'`);
  }

  return {
    from: fromId,
    path: fanOut.path.trim(),
    maxItems,
    emptyBehavior,
  };
}

/**
 * 从上游已完成节点的 outputs 中解析动态扇出切片列表。
 */
export function resolveFanOutItems(fanOut, nodeStates) {
  const fromState = nodeStates?.get(fanOut.from);
  const raw = getDotPath(fromState?.outputs, fanOut.path);
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_FANOUT_INPUT',
      reason: `Fan-out source '${fanOut.from}.${fanOut.path}' did not resolve to an array`,
    };
  }
  if (raw.length > fanOut.maxItems) {
    return {
      ok: false,
      code: 'FANOUT_LIMIT_EXCEEDED',
      reason: `Fan-out source '${fanOut.from}.${fanOut.path}' produced ${raw.length} items, exceeding maxItems=${fanOut.maxItems}`,
    };
  }
  if (raw.length === 0 && fanOut.emptyBehavior === 'fail') {
    return {
      ok: false,
      code: 'EMPTY_FANOUT_INPUT',
      reason: `Fan-out source '${fanOut.from}.${fanOut.path}' returned empty array with emptyBehavior=fail`,
    };
  }
  return { ok: true, items: raw };
}

/**
 * 为动态扇出切片生成隔离的子节点定义；严格锁定父节点 role，禁止切片越权提权。
 */
export function buildFanOutShardNode(parentNode, item, index, total) {
  const shardId = `${parentNode.id}__${index}`;
  const itemObj = isObject(item) ? item : null;
  const pickStr = (val, fallback) => (typeof val === 'string' && val.trim() ? val.trim() : fallback);

  return {
    id: shardId,
    role: parentNode.role,
    title: pickStr(itemObj?.title, `${parentNode.title} [${index + 1}/${total}]`),
    description: pickStr(itemObj?.description, parentNode.description),
    action: parentNode.action,
    // 安全边界：item 来自上游不可信输出，禁止其覆盖执行命令 / 模型 / 执行器（防注入提权）。
    command: parentNode.command,
    model: parentNode.model,
    executor: parentNode.executor,
    approval: null,
    when: null,
    fanOut: null,
    isolation: parentNode.isolation,
    gate: parentNode.gate,
    // 分片必须继承父节点写集声明，保证并发分片间重叠写集仍然串行化。
    writeScope: Array.isArray(parentNode.writeScope) ? [...parentNode.writeScope] : null,
    retry: parentNode.retry ? { ...parentNode.retry } : { maxAttempts: 0, backoffMs: 500 },
    dependsOn: [...(parentNode.dependsOn || [])],
    meta: {
      ...(isObject(parentNode.meta) ? parentNode.meta : {}),
      fanOutParent: parentNode.id,
      fanOutIndex: index,
      fanOutTotal: total,
      fanOutItem: item,
    },
  };
}
