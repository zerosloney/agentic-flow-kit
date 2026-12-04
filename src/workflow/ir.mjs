import path from 'node:path';
import { parseDag } from './dag/definition.mjs';
import { WORKFLOW_FEATURES } from '../kernel/workflow-features.mjs';
import { isObject } from '../kernel/is-object.mjs';

export { WORKFLOW_FEATURES } from '../kernel/workflow-features.mjs';

const ACTIONS = new Set(['noop', 'work-order', 'run-script', 'human-approval', 'diagnose', 'patch']);
const OUTPUT_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean']);

// 与 schemas/workflow.schema.json 顶层 properties 保持同步（tests/workflow-ir.test.mjs 对拍）。
export const WORKFLOW_TOP_LEVEL_KEYS = Object.freeze([
  '$schema', 'name', 'version', 'description', 'defaultRole', 'maxConcurrency', 'budget', 'runtime', 'nodes',
]);
const TOP_LEVEL_KEY_SET = new Set(WORKFLOW_TOP_LEVEL_KEYS);

function invalid(message, code = 'INVALID_WORKFLOW') {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function validatePositive(value, label, { integer = true, max = null, min = 0 } = {}) {
  if (value === undefined) return;
  const ok = integer ? Number.isInteger(value) : Number.isFinite(value);
  if (!ok || value < min || (max !== null && value > max)) {
    invalid(`${label} must be ${integer ? 'an integer' : 'a number'} between ${min} and ${max ?? 'Infinity'}`);
  }
}

function validateSafeRel(value, label) {
  const text = String(value || '').replace(/\\/g, '/');
  if (!text || path.posix.isAbsolute(text) || /^[A-Za-z]:\//.test(text)) {
    invalid(`${label} must be a workspace-relative path`);
  }
  const normalized = path.posix.normalize(text);
  if (normalized === '..' || normalized.startsWith('../')) {
    invalid(`${label} must not escape the workspace`);
  }
}

function validateOutputSchema(schema, label) {
  if (!isObject(schema) || !OUTPUT_TYPES.has(schema.type)) invalid(`${label}.type is invalid`);
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some((x) => typeof x !== 'string'))) {
    invalid(`${label}.required must be an array of strings`);
  }
  if (schema.properties !== undefined && !isObject(schema.properties)) invalid(`${label}.properties must be an object`);
  if (schema.items !== undefined && !isObject(schema.items)) invalid(`${label}.items must be an object`);
}

export function validateWorkflow(input) {
  if (!isObject(input)) invalid('workflow must be a JSON object');
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL_KEY_SET.has(key)) invalid(`workflow has unknown top-level key '${key}'`);
  }
  if (input.version === undefined || input.version === null || input.version === '') invalid('workflow.version is required');
  if (!Array.isArray(input.nodes) || input.nodes.length === 0) invalid('workflow.nodes must be a non-empty array');

  // 复用 DAG 的 ID、依赖、环路、条件、扇出、预算与写集校验，保持便携引擎和 IR 同源。
  parseDag(input);

  if (input.maxConcurrency !== undefined) validatePositive(input.maxConcurrency, 'workflow.maxConcurrency', { max: 64, min: 1 });
  if (input.budget !== undefined) {
    if (!isObject(input.budget)) invalid('workflow.budget must be an object');
    validatePositive(input.budget.maxTokens, 'workflow.budget.maxTokens', { min: 1 });
    validatePositive(input.budget.maxCostUsd, 'workflow.budget.maxCostUsd', { integer: false });
    validatePositive(input.budget.maxDurationMs, 'workflow.budget.maxDurationMs', { min: 1 });
    validatePositive(input.budget.maxNodes, 'workflow.budget.maxNodes', { min: 1 });
    validatePositive(input.budget.maxFanOutItems, 'workflow.budget.maxFanOutItems', { max: 64, min: 1 });
  }
  if (input.runtime !== undefined) {
    if (!isObject(input.runtime)) invalid('workflow.runtime must be an object');
    for (const key of ['isolate', 'selfHeal']) {
      if (input.runtime[key] !== undefined && typeof input.runtime[key] !== 'boolean') invalid(`workflow.runtime.${key} must be boolean`);
    }
    if (input.runtime.mergeStrategy !== undefined && !['fail-fast', 'ours', 'theirs', 'resolver'].includes(input.runtime.mergeStrategy)) {
      invalid('workflow.runtime.mergeStrategy is invalid');
    }
    validatePositive(input.runtime.maxHealingDepth, 'workflow.runtime.maxHealingDepth');
    validatePositive(input.runtime.maxHealingBudget, 'workflow.runtime.maxHealingBudget');
  }

  for (const [index, node] of input.nodes.entries()) {
    const label = `workflow.nodes[${index}]`;
    if (!isObject(node)) invalid(`${label} must be an object`);
    if (node.action !== undefined && !ACTIONS.has(node.action)) invalid(`${label}.action is invalid`);
    if (node.instruction !== undefined && typeof node.instruction !== 'string') invalid(`${label}.instruction must be a string`);
    if (node.action === 'run-script' && (typeof node.command !== 'string' || !node.command.trim())) {
      invalid(`${label}.command is required for run-script nodes`);
    }
    if (node.args !== undefined && (!Array.isArray(node.args) || node.args.some((x) => typeof x !== 'string'))) {
      invalid(`${label}.args must be an array of strings`);
    }
    if (node.timeout !== undefined) validatePositive(node.timeout, `${label}.timeout`);
    if (node.outputSchema !== undefined) validateOutputSchema(node.outputSchema, `${label}.outputSchema`);
    if (node.artifacts !== undefined) {
      if (!Array.isArray(node.artifacts)) invalid(`${label}.artifacts must be an array`);
      for (const [artifactIndex, artifact] of node.artifacts.entries()) {
        const alabel = `${label}.artifacts[${artifactIndex}]`;
        if (!isObject(artifact) || typeof artifact.path !== 'string' || !artifact.path.trim()) invalid(`${alabel}.path is required`);
        validateSafeRel(artifact.path, `${alabel}.path`);
        if (artifact.type !== undefined && !['file', 'report', 'data', 'link'].includes(artifact.type)) invalid(`${alabel}.type is invalid`);
        if (artifact.required !== undefined && typeof artifact.required !== 'boolean') invalid(`${alabel}.required must be boolean`);
      }
    }
  }

  return structuredClone(input);
}

export function workflowFeatures(spec) {
  const validated = validateWorkflow(spec);
  const features = new Set();
  for (const node of validated.nodes) {
    if (node.fanOut) features.add('fanout');
    if (node.when && node.when.always !== true) features.add('conditions');
    if (node.action === 'human-approval' || node.approval) features.add('mid-run-approval');
    if (node.action === 'run-script') features.add('deterministic-command');
    if (node.outputSchema) features.add('typed-results');
    if (node.artifacts?.length) features.add('artifacts');
  }
  if ((validated.maxConcurrency || 1) > 1) features.add('parallel');
  if (validated.budget) features.add('token-budget');
  if (validated.runtime?.isolate) features.add('worktree-isolation');
  if (validated.runtime?.selfHeal) features.add('self-healing');
  if (validated.runtime?.executor === 'workspace') features.add('cross-repo');
  return [...features].sort();
}

export function missingWorkflowFeatures(spec, capabilities) {
  const supported = new Set(Array.isArray(capabilities) ? capabilities : []);
  return workflowFeatures(spec).filter((feature) => !supported.has(feature));
}

export function assertWorkflowSupported(spec, capabilities, hostName = 'host') {
  const missing = missingWorkflowFeatures(spec, capabilities);
  if (missing.length) {
    invalid(`host '${hostName}' does not support workflow features: ${missing.join(', ')}`, 'WORKFLOW_CAPABILITY_MISMATCH');
  }
  return true;
}
