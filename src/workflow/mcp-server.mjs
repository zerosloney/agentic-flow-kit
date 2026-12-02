import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import roleRegistry from '../kernel/role-registry.cjs';
import { evaluateMcpCall, recordMcpAudit } from '../install/mcp-gateway.mjs';
import { readKitVersion } from '../install/version.mjs';
import { runGovernanceProbes, toGateVerdict } from '../governance/probes.mjs';
import { DAG_RUNS_DIR_REL, NODE_STATUS } from './dag/constants.mjs';
import { validateRunId } from './dag/definition.mjs';
import { readDagRun } from './dag/run-store.mjs';
import { evaluateDagRunForCi } from './dag-ci-bridge.mjs';
import {
  TicketRouter,
  projectRolePerspective,
  allocateBudgetAndTruncate,
  scrubSecrets,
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

function scrubValue(value) {
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(scrubValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v);
    return out;
  }
  return value;
}

function summarizeNodes(nodesObj) {
  const nodes = nodesObj && typeof nodesObj === 'object' ? Object.values(nodesObj) : [];
  const counts = {
    total: nodes.length,
    completed: 0,
    failed: 0,
    running: 0,
    blocked: 0,
    skipped: 0,
    pending: 0,
    ready: 0,
  };
  for (const n of nodes) {
    const st = String(n?.status || '').toUpperCase();
    if (st === NODE_STATUS.COMPLETED) counts.completed += 1;
    else if (st === NODE_STATUS.FAILED) counts.failed += 1;
    else if (st === NODE_STATUS.RUNNING) counts.running += 1;
    else if (st === NODE_STATUS.BLOCKED) counts.blocked += 1;
    else if (st === NODE_STATUS.SKIPPED) counts.skipped += 1;
    else if (st === NODE_STATUS.READY) counts.ready += 1;
    else counts.pending += 1;
  }
  return counts;
}

function listDagRunSummaries(targetAbs, limit = 10) {
  const capped = Math.max(1, Math.min(50, Number(limit) || 10));
  const runsDir = path.join(targetAbs, DAG_RUNS_DIR_REL);
  if (!fs.existsSync(runsDir)) return [];
  const items = [];
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json') && !f.includes('.tmp'));
  } catch {
    return [];
  }
  for (const file of files) {
    try {
      const snap = JSON.parse(fs.readFileSync(path.join(runsDir, file), 'utf8'));
      if (!snap || typeof snap !== 'object' || Array.isArray(snap)) continue;
      items.push({
        runId: snap.runId || file.replace(/\.json$/, ''),
        pipeline: snap.pipeline || snap.pipelineDefinition?.name || null,
        status: snap.status || 'UNKNOWN',
        startedAt: snap.startedAt || null,
        updatedAt: snap.updatedAt || null,
        finishedAt: snap.finishedAt || null,
        nodeCounts: summarizeNodes(snap.nodes),
      });
    } catch {
      // 跳过损坏快照
    }
  }
  items.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.startedAt || '') || 0;
    const tb = Date.parse(b.updatedAt || b.startedAt || '') || 0;
    return tb - ta;
  });
  return items.slice(0, capped);
}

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
        const scrubbed = scrubValue(rawPerspective);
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
        if (request?.id == null && String(request?.method || '').startsWith('notifications/')) {
          return;
        }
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
