import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import roleRegistry from '../kernel/role-registry.cjs';
import { evaluateMcpCall, recordMcpAudit } from '../install/mcp-gateway.mjs';
import { readKitVersion } from '../install/version.mjs';
import { runGovernanceProbes, toGateVerdict } from '../governance/probes.mjs';
import { validateRunId } from './dag/definition.mjs';
import { readDagRun, listDagRunSummaries, summarizeNodes } from './dag/run-store.mjs';
import { parseDag, DagEngine, detectWriteScopeConflicts } from './dag-engine.mjs';
import { createHandoffEnvelope, writeHandoffFile } from '../install/handoff.mjs';
import { resolvePrivateKeyPath } from '../install/notary.mjs';
import { evaluateDagRunForCi } from './dag-ci-bridge.mjs';
import {
  TicketRouter,
  projectRolePerspective,
  allocateBudgetAndTruncate,
  scrubSecrets,
  deepScrubSecrets,
} from './ticket-router.mjs';
import { FailureClassifier, readSelfHealingRecords } from './self-healing.mjs';
import {
  loadPrescriptionStore,
  matchPrescriptionsForFailure,
  calculateDecayedConfidence,
} from './prescription-flywheel.mjs';
import { listManagedWorktrees, readWorktreeRecords } from './worktree-arbiter.mjs';

const {
  ROLE_DEFINITIONS,
  ROLE_ALIASES,
  WORKFLOW_READONLY_MCP_TOOLS,
  resolveActiveRole,
  resolveCanonicalRole,
  getRoleTokenBudget,
} = roleRegistry;

export const WORKFLOW_MCP_SERVER_NAME = 'flow-kit-workflow';

export const WORKFLOW_MCP_TOOLS = Object.freeze([
  {
    name: 'dag_status',
    description: 'Inspect DAG run status snapshots and node counts (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional DAG run ID to inspect in detail.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum runs to list when runId is omitted (default 10).' },
      },
    },
  },
  {
    name: 'ticket_distill',
    description: 'Distill upstream DAG tickets using role-perspective projection, secret scrubbing, and token budget allocation.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'DAG run ID to distill tickets for.' },
        role: { type: 'string', description: 'Target perspective role (only affects projection perspective, not RBAC).' },
        maxChars: { type: 'integer', minimum: 1000, maximum: 64000, description: 'Optional character budget override.' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'heal_diagnose',
    description: 'Classify workflow failure output, query self-healing records, and match historical prescriptions.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional DAG run ID to read recorded self-healing attempts.' },
        errorText: { type: 'string', description: 'Error message or stack trace text.' },
        stdout: { type: 'string', description: 'Optional stdout output.' },
        stderr: { type: 'string', description: 'Optional stderr output.' },
        rejectReasons: { type: 'array', items: { type: 'string' }, description: 'Optional rejection reasons from reviewer/gateway.' },
        topK: { type: 'integer', minimum: 1, maximum: 20, description: 'Max matched prescriptions (default 3).' },
      },
    },
  },
  {
    name: 'prescriptions_query',
    description: 'Query cross-run healing prescriptions ranked by time-decayed confidence.',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Filter by normalized failure category.' },
        module: { type: 'string', description: 'Filter by module name substring.' },
        query: { type: 'string', description: 'Case-insensitive keyword filter.' },
        minConfidence: { type: 'number', minimum: 0, maximum: 1, description: 'Minimum decayed confidence threshold.' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum entries to return (default 20).' },
      },
    },
  },
  {
    name: 'worktree_list',
    description: 'List managed DAG git worktree sandboxes and optional run merge records.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Optional DAG run ID filter.' },
      },
    },
  },
  {
    name: 'gate_check',
    description: 'Run read-only governance probes and optional DAG CI verdict check.',
    inputSchema: {
      type: 'object',
      properties: {
        strict: { type: 'boolean', description: 'Enable strict warning promotion and strict missing-DAG checks.' },
        probes: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional subset of governance probes to run.',
        },
        runId: { type: 'string', description: 'Optional DAG run ID for CI bridge evaluation.' },
      },
    },
  },
  {
    name: 'dag_plan_preview',
    description: 'Validate a DAG definition and preview topological order, writeScope conflicts, budget, and special nodes (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        definition: { type: 'object', description: 'Inline DAG pipeline definition JSON object.' },
        file: { type: 'string', description: 'Workspace-relative path to a DAG pipeline JSON file.' },
      },
    },
  },
  {
    name: 'dag_approve',
    description: 'Approve a pending human-approval node in a suspended DAG run (governor / orchestrator only).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Suspended DAG run ID.' },
        nodeId: { type: 'string', description: 'Optional approval node ID (auto-selected when exactly one is pending).' },
        approver: { type: 'string', description: 'Optional approver identity override.' },
        comment: { type: 'string', description: 'Optional approval rationale.' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'dag_reject',
    description: 'Reject a pending human-approval node in a suspended DAG run and mark it REJECTED (governor / orchestrator only).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'Suspended DAG run ID.' },
        nodeId: { type: 'string', description: 'Optional approval node ID (auto-selected when exactly one is pending).' },
        approver: { type: 'string', description: 'Optional approver identity override.' },
        comment: { type: 'string', description: 'Optional rejection rationale.' },
      },
      required: ['runId'],
    },
  },
  {
    name: 'handoff_create',
    description: 'Create and optionally sign a multi-agent handoff envelope (for non-readonly roles).',
    inputSchema: {
      type: 'object',
      properties: {
        toRole: { type: 'string', description: 'Downstream target role.' },
        task: { type: 'string', description: 'Task identifier or short label.' },
        summary: { type: 'string', description: 'Concise summary of deliverables and constraints.' },
        artifacts: { type: 'array', items: { type: 'string' }, description: 'Optional workspace-relative artifact file paths.' },
      },
      required: ['toRole', 'task', 'summary'],
    },
  },
]);

export const WORKFLOW_MCP_RESOURCES = Object.freeze([
  {
    uri: 'flow-kit://dag/runs',
    name: 'DAG Runs Summary',
    description: 'Recent DAG pipeline execution snapshots under .agents/cache/dag-runs.',
    mimeType: 'application/json',
  },
  {
    uri: 'flow-kit://prescriptions',
    name: 'Healing Prescriptions Store',
    description: 'Cross-run self-healing prescriptions ordered by decayed confidence.',
    mimeType: 'application/json',
  },
  {
    uri: 'flow-kit://roles',
    name: 'Canonical Agent Role Registry',
    description: 'Single-source role capabilities, aliases, token budgets, and workflow MCP tool list.',
    mimeType: 'application/json',
  },
]);

function loadEnvToolPolicy(explicitPolicy = null) {
  if (explicitPolicy) {
    if (explicitPolicy instanceof Set) return explicitPolicy;
    if (Array.isArray(explicitPolicy)) return new Set(explicitPolicy.map(String));
    const serverAllow = explicitPolicy?.toolPolicy?.mode === 'allow'
      ? explicitPolicy.toolPolicy.servers?.[WORKFLOW_MCP_SERVER_NAME]
      : explicitPolicy?.servers?.[WORKFLOW_MCP_SERVER_NAME];
    if (Array.isArray(serverAllow)) return new Set(serverAllow.map(String));
  }
  try {
    const policyFile = process.env.FLOW_KIT_MCP_TOOL_POLICY;
    if (policyFile && fs.existsSync(policyFile)) {
      const parsed = JSON.parse(fs.readFileSync(policyFile, 'utf8'));
      if (
        parsed?.toolPolicy?.mode === 'allow'
        && Array.isArray(parsed?.toolPolicy?.servers?.[WORKFLOW_MCP_SERVER_NAME])
      ) {
        return new Set(parsed.toolPolicy.servers[WORKFLOW_MCP_SERVER_NAME].map(String));
      }
    }
  } catch {
    return null;
  }
  return null;
}

function failToolArg(message, code = 'BAD_ARGS') {
  const err = new Error(message);
  err.code = code;
  throw err;
}

// H8：每工具最小参数契约，分派前统一执法（语义仍由各 handler 自行处理）。
const optionalString = (a, key) => {
  const value = a[key];
  if (value == null) return null;
  return typeof value === 'string' && value.trim() !== '' ? null : `${key} must be a non-empty string`;
};
// 可数值化输入（数字或数字串；数组/对象/NaN 串拒绝），语义由 handler 的 Number()+钳制处理。
const isNumberCoercible = (value) =>
  (typeof value === 'number' || typeof value === 'string') && Number.isFinite(Number(value));
const optionalStringAllowEmpty = (a, key) => {
  const value = a[key];
  if (value == null) return null;
  return typeof value === 'string' ? null : `${key} must be a string`;
};
const TOOL_ARG_VALIDATORS = {
  dag_status: (a) => optionalStringAllowEmpty(a, 'runId')
    || (a.limit != null && !isNumberCoercible(a.limit) ? 'limit must be an integer' : null),
  dag_approve: (a) => optionalString(a, 'runId')
    || (a.nodeId != null && typeof a.nodeId !== 'string' ? 'nodeId must be a string' : null),
  dag_reject: (a) => optionalString(a, 'runId')
    || (a.nodeId != null && typeof a.nodeId !== 'string' ? 'nodeId must be a string' : null),
  ticket_distill: (a) => optionalString(a, 'runId')
    || optionalStringAllowEmpty(a, 'role')
    || (a.maxChars != null && !(isNumberCoercible(a.maxChars) && Number(a.maxChars) > 0) ? 'maxChars must be a positive number' : null),
  heal_diagnose: (a) => {
    if (a.runId != null && a.runId !== '' && typeof a.runId !== 'string') return 'runId must be a string';
    for (const key of ['errorText', 'stdout', 'stderr']) {
      if (a[key] != null && typeof a[key] !== 'string') return `${key} must be a string`;
    }
    if (a.rejectReasons != null && !Array.isArray(a.rejectReasons)) return 'rejectReasons must be an array of strings';
    // topK 允许 0/负数等可数值化输入：用点处 || 3 回退默认，不视为类型违约。
    if (a.topK != null && !isNumberCoercible(a.topK)) return 'topK must be a number';
    return null;
  },
  gate_check: (a) => {
    if (a.probes != null && typeof a.probes !== 'string' && !Array.isArray(a.probes)) {
      return 'probes must be a probe name string or an array of probe name strings';
    }
    if (Array.isArray(a.probes) && a.probes.some((p) => typeof p !== 'string')) {
      return 'probes must be a probe name string or an array of probe name strings';
    }
    if (a.runId != null && a.runId !== '' && typeof a.runId !== 'string') return 'runId must be a string';
    return null;
  },
  worktree_list: (a) => (a.runId != null && a.runId !== '' && typeof a.runId !== 'string' ? 'runId must be a string' : null),
};

export function createWorkflowMcpServer({
  target = process.cwd(),
  role = null,
  record = false,
  toolPolicy = null,
  version = null,
} = {}) {
  const targetAbs = path.resolve(target || process.cwd());
  const rawRole = role || resolveActiveRole({}, targetAbs) || 'reviewer';
  const activeRole = resolveCanonicalRole(rawRole) || 'reviewer';
  const serverVersion = version || readKitVersion() || '1.0.0';
  const envAllowSet = loadEnvToolPolicy(toolPolicy);
  const toolSchemas = new Map(WORKFLOW_MCP_TOOLS.map((t) => [t.name, t]));
  const resourceMap = new Map(WORKFLOW_MCP_RESOURCES.map((r) => [r.uri, r]));

  function authorizeTool(toolName, args = {}) {
    if (envAllowSet && !envAllowSet.has(toolName)) {
      return {
        allowed: false,
        decision: 'DENIED_TOOL_POLICY',
        level: 'L0',
        reason: `tool not allowed by MCP tool policy: ${toolName} (server: ${WORKFLOW_MCP_SERVER_NAME})`,
      };
    }
    return evaluateMcpCall({
      target: targetAbs,
      role: activeRole,
      server: WORKFLOW_MCP_SERVER_NAME,
      tool: toolName,
      args,
    });
  }

  function listAllowedTools() {
    return WORKFLOW_MCP_TOOLS.filter((tool) => authorizeTool(tool.name, {}).allowed);
  }

  async function executeTool(toolName, args = {}) {
    const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};

    // H8：分派前先过最小参数契约，违反即按 BAD_ARGS 拒绝。
    const validator = TOOL_ARG_VALIDATORS[toolName];
    if (validator) {
      const problem = validator(safeArgs);
      if (problem) failToolArg(`${toolName}: ${problem}`);
    }

    switch (toolName) {
      case 'dag_status': {
        if (safeArgs.runId != null && safeArgs.runId !== '') {
          const snap = readDagRun(targetAbs, String(safeArgs.runId));
          const nodes = Object.fromEntries(
            Object.entries(snap.nodes || {}).map(([id, n]) => [
              id,
              {
                id: n.id || id,
                role: n.role || null,
                status: n.status || null,
                attempts: n.attempts ?? 0,
                error: n.error || null,
                blockReason: n.blockReason || null,
              },
            ]),
          );
          return {
            runId: snap.runId,
            pipeline: snap.pipeline || snap.pipelineDefinition?.name || null,
            status: snap.status || null,
            startedAt: snap.startedAt || null,
            updatedAt: snap.updatedAt || null,
            finishedAt: snap.finishedAt || null,
            nodeCounts: summarizeNodes(snap.nodes),
            nodes,
          };
        }
        const runs = listDagRunSummaries(targetAbs, safeArgs.limit);
        return { total: runs.length, runs };
      }

      case 'ticket_distill': {
        const runId = typeof safeArgs.runId === 'string' ? safeArgs.runId.trim() : '';
        if (!runId) failToolArg('ticket_distill requires a non-empty string runId');
        readDagRun(targetAbs, runId);
        const tickets = new TicketRouter().listTicketsForRun(targetAbs, runId);
        const targetRole = resolveCanonicalRole(safeArgs.role || activeRole) || 'reviewer';
        const rawPerspective = projectRolePerspective(targetRole, tickets);
        const scrubbed = deepScrubSecrets(rawPerspective);
        const requestedMax = Number(safeArgs.maxChars);
        const budgetLimit = Number.isFinite(requestedMax) && requestedMax > 0
          ? Math.min(requestedMax, 64000)
          : getRoleTokenBudget(targetRole);
        const distilled = allocateBudgetAndTruncate(scrubbed, budgetLimit);
        return {
          runId,
          targetRole,
          ticketCount: tickets.length,
          budgetLimit,
          distilled,
        };
      }

      case 'heal_diagnose': {
        let runId = null;
        let healingRecords = [];
        if (safeArgs.runId != null && safeArgs.runId !== '') {
          runId = String(safeArgs.runId).trim();
          validateRunId(runId);
          healingRecords = readSelfHealingRecords(targetAbs, runId);
        }

        const errorText = typeof safeArgs.errorText === 'string' ? safeArgs.errorText : '';
        const stdout = typeof safeArgs.stdout === 'string' ? safeArgs.stdout : '';
        const stderr = typeof safeArgs.stderr === 'string' ? safeArgs.stderr : '';
        const rejectReasons = Array.isArray(safeArgs.rejectReasons)
          ? safeArgs.rejectReasons.map(String)
          : [];
        const hasSignal = Boolean(errorText || stdout || stderr || rejectReasons.length > 0);
        if (!runId && !hasSignal) {
          failToolArg('heal_diagnose requires runId or diagnostic text (errorText/stdout/stderr/rejectReasons)');
        }

        let classification = null;
        let matchedPrescriptions = [];
        if (hasSignal) {
          classification = FailureClassifier.classify({
            error: errorText ? new Error(errorText) : null,
            stdout,
            stderr,
            rejectReasons,
          });
          const store = loadPrescriptionStore(targetAbs);
          const topK = Math.max(1, Math.min(20, Number(safeArgs.topK) || 3));
          matchedPrescriptions = matchPrescriptionsForFailure(store, { classification, topK });
        }

        return {
          runId,
          classification,
          matchedPrescriptions,
          healingRecords,
        };
      }

      case 'prescriptions_query': {
        const now = Date.now();
        const store = loadPrescriptionStore(targetAbs);
        const categoryFilter = typeof safeArgs.category === 'string'
          ? safeArgs.category.trim().toLowerCase()
          : '';
        const moduleFilter = typeof safeArgs.module === 'string'
          ? safeArgs.module.trim().toLowerCase()
          : '';
        const queryFilter = typeof safeArgs.query === 'string'
          ? safeArgs.query.trim().toLowerCase()
          : '';
        const minConfidence = safeArgs.minConfidence != null ? Number(safeArgs.minConfidence) : null;
        const limit = Math.max(1, Math.min(100, Number(safeArgs.limit) || 20));

        const enriched = store
          .map((rx) => ({
            ...rx,
            decayedConfidence: calculateDecayedConfidence(rx, { now }),
          }))
          .filter((rx) => {
            if (categoryFilter && String(rx.category || '').toLowerCase() !== categoryFilter) return false;
            if (moduleFilter && !String(rx.module || '').toLowerCase().includes(moduleFilter)) return false;
            if (minConfidence !== null && Number.isFinite(minConfidence) && rx.decayedConfidence < minConfidence) {
              return false;
            }
            if (queryFilter) {
              const haystack = JSON.stringify(rx).toLowerCase();
              if (!haystack.includes(queryFilter)) return false;
            }
            return true;
          })
          .sort((a, b) => b.decayedConfidence - a.decayedConfidence);

        return {
          total: enriched.length,
          prescriptions: enriched.slice(0, limit),
        };
      }

      case 'worktree_list': {
        const runId = safeArgs.runId != null && safeArgs.runId !== ''
          ? String(safeArgs.runId).trim()
          : null;
        if (runId) validateRunId(runId);
        const worktrees = await listManagedWorktrees(targetAbs, { runId });
        if (runId) {
          return {
            runId,
            record: readWorktreeRecords(targetAbs, runId),
            worktrees,
          };
        }
        return { worktrees };
      }

      case 'gate_check': {
        const strict = Boolean(safeArgs.strict);
        const probes = safeArgs.probes ?? null;
        const batch = runGovernanceProbes({ target: targetAbs, probes });
        const verdict = toGateVerdict(batch, { strict });

        let runId = safeArgs.runId != null && safeArgs.runId !== '' ? String(safeArgs.runId).trim() : null;
        if (runId) validateRunId(runId);
        let dagCi = evaluateDagRunForCi(targetAbs, { runId, strict });
        if (!runId && !dagCi.hasRuns && !strict) {
          dagCi = null;
        }

        return {
          ok: Boolean(verdict.passed) && (!dagCi || Boolean(dagCi.ok)),
          verdict: verdict.verdict,
          passed: verdict.passed,
          strict,
          guards: verdict.guards,
          remediation: verdict.remediation,
          dagCi,
        };
      }

      case 'dag_plan_preview': {
        let def = safeArgs.definition;
        if (!def && typeof safeArgs.file === 'string' && safeArgs.file.trim()) {
          const fileAbs = path.resolve(targetAbs, safeArgs.file.trim());
          const rel = path.relative(targetAbs, fileAbs);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            failToolArg(`Path '${safeArgs.file}' escapes workspace root`, 'INVALID_PATH');
          }
          if (!fs.existsSync(fileAbs)) {
            failToolArg(`DAG file not found: ${safeArgs.file}`, 'FILE_NOT_FOUND');
          }
          def = JSON.parse(fs.readFileSync(fileAbs, 'utf8'));
        }
        if (!def || typeof def !== 'object') {
          failToolArg('dag_plan_preview requires either definition object or workspace-relative file');
        }
        const dag = parseDag(def);
        const writeScopeConflicts = detectWriteScopeConflicts(dag);
        return {
          name: dag.name,
          version: dag.version,
          maxConcurrency: dag.maxConcurrency,
          topologicalOrder: dag.topologicalOrder,
          budget: dag.budget || null,
          writeScopeConflicts,
          approvalNodes: dag.nodes.filter((n) => n.action === 'human-approval').map((n) => n.id),
          fanOutNodes: dag.nodes.filter((n) => Boolean(n.fanOut)).map((n) => n.id),
          conditionalNodes: dag.nodes.filter((n) => Boolean(n.when)).map((n) => n.id),
        };
      }

      case 'dag_approve':
      case 'dag_reject': {
        const runId = typeof safeArgs.runId === 'string' ? safeArgs.runId.trim() : '';
        if (!runId) failToolArg(`${toolName} requires a non-empty string runId`);
        const engine = DagEngine.load(targetAbs, runId);
        const pending = engine.getPendingApprovals();
        let targetNodeId = typeof safeArgs.nodeId === 'string' && safeArgs.nodeId.trim()
          ? safeArgs.nodeId.trim()
          : null;
        if (!targetNodeId) {
          if (pending.length === 1) {
            targetNodeId = pending[0].nodeId;
          } else if (pending.length === 0) {
            failToolArg(`DAG run '${runId}' has no node awaiting human approval`);
          } else {
            failToolArg(`DAG run '${runId}' has multiple pending approval nodes (${pending.map((p) => p.nodeId).join(', ')}); specify nodeId`);
          }
        }
        const explicitApprover = typeof safeArgs.approver === 'string' ? safeArgs.approver.trim() : '';
        const envApprover = typeof process.env.FLOW_KIT_APPROVER === 'string'
          ? process.env.FLOW_KIT_APPROVER.trim()
          : '';
        const approver = explicitApprover || envApprover || activeRole;
        const comment = typeof safeArgs.comment === 'string' ? safeArgs.comment : null;
        const outcome = toolName === 'dag_approve'
          ? engine.approveNode(targetNodeId, { approver, comment })
          : engine.rejectNode(targetNodeId, { approver, comment });
        return {
          ...outcome,
          status: engine.status,
        };
      }

      case 'handoff_create': {
        const toRole = typeof safeArgs.toRole === 'string' ? safeArgs.toRole.trim() : '';
        const task = typeof safeArgs.task === 'string' ? safeArgs.task.trim() : '';
        const summary = typeof safeArgs.summary === 'string' ? safeArgs.summary.trim() : '';
        if (!toRole || !task || !summary) {
          failToolArg('handoff_create requires non-empty toRole, task, and summary');
        }
        const artifacts = Array.isArray(safeArgs.artifacts)
          ? safeArgs.artifacts.map((a) => String(a || '').trim()).filter(Boolean)
          : [];
        const privKeyPath = resolvePrivateKeyPath(targetAbs);
        let signWithKey = null;
        if (fs.existsSync(privKeyPath)) {
          try {
            signWithKey = fs.readFileSync(privKeyPath, 'utf8');
          } catch {
            signWithKey = null;
          }
        }
        const envelope = createHandoffEnvelope({
          target: targetAbs,
          fromRole: activeRole,
          toRole,
          task,
          summary,
          artifacts,
          signWithKey,
        });
        const outFile = path.join(targetAbs, '.agents', 'handoffs', `${envelope.id}.json`);
        writeHandoffFile(outFile, envelope);
        return {
          id: envelope.id,
          file: `.agents/handoffs/${envelope.id}.json`,
          fromRole: activeRole,
          toRole,
          signed: Boolean(signWithKey),
          warnings: envelope.warnings || [],
        };
      }

      default:
        failToolArg(`unknown tool: ${toolName}`, 'UNKNOWN_TOOL');
    }
  }

  async function readResource(uri) {
    if (uri === 'flow-kit://dag/runs') {
      return { runs: listDagRunSummaries(targetAbs, 20) };
    }
    if (uri === 'flow-kit://prescriptions') {
      const now = Date.now();
      const prescriptions = loadPrescriptionStore(targetAbs).map((rx) => ({
        ...rx,
        decayedConfidence: calculateDecayedConfidence(rx, { now }),
      }));
      return { total: prescriptions.length, prescriptions };
    }
    if (uri === 'flow-kit://roles') {
      return {
        roles: ROLE_DEFINITIONS,
        aliases: ROLE_ALIASES,
        workflowTools: WORKFLOW_READONLY_MCP_TOOLS,
      };
    }
    failToolArg(`unknown resource: ${uri}`, 'UNKNOWN_RESOURCE');
  }

  async function handleRequest(request) {
    const id = Object.prototype.hasOwnProperty.call(request || {}, 'id') ? request.id : null;
    const method = request?.method;
    const params = request?.params || {};

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: WORKFLOW_MCP_SERVER_NAME, version: serverVersion },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: listAllowedTools() } };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (!toolName || !toolSchemas.has(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `unknown tool: ${toolName}` },
        };
      }

      const toolArgs = params?.arguments && typeof params.arguments === 'object'
        ? params.arguments
        : {};
      const evalRes = authorizeTool(toolName, toolArgs);

      if (record) {
        recordMcpAudit(targetAbs, {
          role: activeRole,
          server: WORKFLOW_MCP_SERVER_NAME,
          tool: toolName,
          level: evalRes.level || 'L0',
          args: toolArgs,
          decision: evalRes.decision || (evalRes.allowed ? 'ALLOWED' : 'DENIED_RBAC'),
          reason: evalRes.reason || '',
        });
      }

      if (!evalRes.allowed) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32604,
            message: evalRes.reason || `tool '${toolName}' denied for role '${activeRole}'`,
          },
        };
      }

      try {
        const data = await executeTool(toolName, toolArgs);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: err?.message || String(err),
                code: err?.code || 'TOOL_EXECUTION_ERROR',
              }),
            }],
          },
        };
      }
    }

    if (method === 'resources/list') {
      const rbac = evaluateMcpCall({
        target: targetAbs,
        role: activeRole,
        server: WORKFLOW_MCP_SERVER_NAME,
        tool: 'read_resource',
        args: {},
      });
      return {
        jsonrpc: '2.0',
        id,
        result: { resources: rbac.allowed ? [...WORKFLOW_MCP_RESOURCES] : [] },
      };
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (!uri || !resourceMap.has(uri)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `unknown resource: ${uri}` },
        };
      }
      const rbac = evaluateMcpCall({
        target: targetAbs,
        role: activeRole,
        server: WORKFLOW_MCP_SERVER_NAME,
        tool: 'read_resource',
        args: { uri },
      });
      if (!rbac.allowed) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32604, message: rbac.reason || `resource '${uri}' denied for role '${activeRole}'` },
        };
      }
      const data = await readResource(uri);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(data, null, 2),
          }],
        },
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    };
  }

  return {
    serverName: WORKFLOW_MCP_SERVER_NAME,
    role: activeRole,
    listAllowedTools,
    handleRequest,
  };
}

export function serveWorkflowMcpStdio({
  target = process.cwd(),
  role = null,
  record = false,
  input = process.stdin,
  output = process.stdout,
  toolPolicy = null,
  version = null,
} = {}) {
  const server = createWorkflowMcpServer({ target, role, record, toolPolicy, version });
  const send = (message) => {
    output.write(`${JSON.stringify(message)}\n`);
  };

  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let queue = Promise.resolve();
    let failed = false;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      queue = queue.then(async () => {
        let request;
        try {
          request = JSON.parse(trimmed);
        } catch {
          send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
          return;
        }
        // JSON-RPC notifications（无 id）不得返回响应。
        if (!Object.hasOwn(request ?? {}, 'id')) return;
        const reply = await server.handleRequest(request);
        if (reply !== undefined) send(reply);
      }).catch((err) => {
        if (!failed) {
          failed = true;
          reject(err);
        }
      });
    });

    rl.on('close', () => {
      queue.then(() => {
        if (!failed) resolve(0);
      }, (err) => {
        if (!failed) reject(err);
      });
    });

    rl.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}
