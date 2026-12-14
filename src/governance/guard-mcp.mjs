// Guard MCP server — 带外强制的最小中介层。
//
// 设计（ADR 2026-12-12-guard-mcp）：
//   - 写 / 命令 / 提交不再直接依赖宿主 hook，而是经 MCP 工具统一走 pre-write-check / pre-shell-check；
//   - 判据单源仍是既有 hook 脚本（spawn 调用，不复制规则）；
//   - 默认 fail-closed：hook 缺失、非零退出、不可解析输出、MCP 策略拒绝，都不执行动作；
//   - 只做用户显式声明的动作：guard_write 写指定文件，guard_shell 执行 tokenized 命令，
//     guard_commit 只提交已暂存内容（不 add、不 push）；
//   - 每次工具调用写 .agents/mcp-audit.jsonl（复用 mcp-gateway 审计单源）。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { evaluateMcpCall, recordMcpAudit } from '../install/mcp-gateway.mjs';
import { RUNTIME_HOOKS, RUNTIME_SCRIPTS, RUNTIME_ROOT, KIT_ROOT } from '../install/runtime-paths.mjs';
import { readKitVersion } from '../install/version.mjs';
import { tokenizeCommandLine, resolveWindowsExecutable, validateWindowsArgv } from '../workflow/agent-executor.mjs';

export const GUARD_MCP_SERVER_NAME = 'flow-kit-guard';
const MAX_OUTPUT = 64 * 1024;

export const GUARD_TOOLS = Object.freeze([
  {
    name: 'guard_write',
    description: 'Write one file through MCP policy + pre-write-check. Fails closed; path must stay inside the target.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'content'],
      properties: {
        path: { type: 'string', description: 'Target-relative file path.' },
        content: { type: 'string', description: 'Full file content to write.' },
      },
    },
  },
  {
    name: 'guard_shell',
    description: 'Execute one tokenized command through MCP policy + pre-shell-check. No shell metacharacters; cwd must stay inside the target.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'Command line without shell metacharacters; quoted arguments are supported.' },
        cwd: { type: 'string', description: 'Target-relative working directory (default: target root).' },
      },
    },
  },
  {
    name: 'guard_patch',
    description: 'Apply structured oldText/newText edits to one file through MCP policy + pre-write-check. Refuses missing/ambiguous matches.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'edits'],
      properties: {
        path: { type: 'string', description: 'Target-relative file path.' },
        expectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional precondition: current file SHA-256.' },
        edits: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['oldText', 'newText'],
            properties: {
              oldText: { type: 'string', description: 'Exact text to replace; must occur once unless replaceAll is true.' },
              newText: { type: 'string', description: 'Replacement text.' },
              replaceAll: { type: 'boolean', description: 'Replace every occurrence (default false).' },
            },
          },
        },
      },
    },
  },
  {
    name: 'guard_delete',
    description: 'Delete one file through MCP policy + pre-write-check. Directories and protected paths are refused.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Target-relative file path.' },
        expectedSha256: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Optional precondition: current file SHA-256.' },
      },
    },
  },
  {
    name: 'guard_commit',
    description: 'Commit already-staged changes through MCP policy + pre-shell-check. Never stages or pushes.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['message'],
      properties: {
        message: { type: 'string', description: 'Commit message.' },
      },
    },
  },
  {
    name: 'guard_status',
    description: 'Read guard role, target and hook availability. Does not modify anything.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  },
]);

const POLICY_TOOL = Object.freeze({
  guard_write: 'write_file',
  guard_patch: 'write_file',
  guard_delete: 'delete_file',
  guard_shell: 'execute_command',
  guard_commit: 'execute_command',
  guard_status: 'read_file',
});

function textResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function trimOutput(text) {
  const s = String(text || '');
  if (s.length <= MAX_OUTPUT) return s;
  return `${s.slice(0, MAX_OUTPUT)}\n… (truncated ${s.length - MAX_OUTPUT} chars)`;
}

function targetReal(target) {
  const abs = path.resolve(target);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function isOutside(base, candidate) {
  const rel = path.relative(base, candidate);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

// 目标根内解析：拒绝绝对逃逸、../ 逃逸与已有符号链接逃逸。
export function resolveInsideTarget(target, rel) {
  const base = targetReal(target);
  const abs = path.resolve(base, String(rel || '').trim());
  if (isOutside(base, abs)) throw new Error(`path escapes target: ${rel}`);
  let probe = abs;
  while (probe && !fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (probe && fs.existsSync(probe)) {
    const real = fs.realpathSync(probe);
    if (isOutside(base, real)) throw new Error(`path resolves outside target: ${rel}`);
  }
  return abs;
}

function hookEnv(target) {
  return {
    ...process.env,
    FLOW_KIT_PROJECT_ROOT: target,
    FLOW_KIT_RUNTIME_SCRIPTS: RUNTIME_SCRIPTS,
    FLOW_KIT_RUNTIME_ROOT: RUNTIME_ROOT,
    FLOW_KIT_CLI_ROOT: KIT_ROOT,
  };
}

// 复用 hook 单源；guard 一律 fail-closed（缺失/异常/ask 都按 deny）。
export function runGuardHook(target, hookName, payload, { timeoutMs = 120000 } = {}) {
  const file = path.join(RUNTIME_HOOKS, hookName);
  if (!fs.existsSync(file)) {
    return { decision: 'deny', reason: `hook missing: ${hookName}` };
  }
  const res = spawnSync(process.execPath, [file], {
    cwd: target,
    encoding: 'utf8',
    input: JSON.stringify(payload),
    env: hookEnv(target),
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (res.error) return { decision: 'deny', reason: `hook error: ${res.error.message}` };
  if (res.status !== 0) {
    return { decision: 'deny', reason: `hook exit ${res.status}: ${trimOutput(res.stderr || res.stdout)}` };
  }
  const out = String(res.stdout || '').trim();
  if (!out) return { decision: 'allow' };
  let parsed = null;
  for (const line of out.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      parsed = JSON.parse(trimmed);
      break;
    } catch {
      /* 继续找上一行 */
    }
  }
  if (!parsed) return { decision: 'deny', reason: 'hook output is not parseable JSON (fail-closed)' };
  const decision = parsed?.hookSpecificOutput?.permissionDecision;
  if (decision === 'deny' || decision === 'ask') {
    return {
      decision: 'deny',
      reason: String(parsed?.hookSpecificOutput?.permissionDecisionReason || `hook decision: ${decision}`),
    };
  }
  return { decision: 'allow', context: parsed?.hookSpecificOutput?.additionalContext || '' };
}

function runCommand(argv, { cwd, timeoutMs = 120000 } = {}) {
  const binary = process.platform === 'win32' ? resolveWindowsExecutable(argv[0]) : argv[0];
  if (!binary) return { status: null, stdout: '', stderr: '', error: `command not found: ${argv[0]}` };
  const isCmdShim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const common = { cwd, shell: false, encoding: 'utf8', timeout: timeoutMs, windowsHide: true };
  let res;
  if (isCmdShim) {
    const fullArgv = [binary, ...argv.slice(1)];
    const problem = validateWindowsArgv(fullArgv);
    if (problem) return { status: null, stdout: '', stderr: '', error: problem };
    res = spawnSync('cmd.exe', ['/d', '/s', '/c', `"${fullArgv.map((a) => `"${a}"`).join(' ')}"`], {
      ...common, windowsVerbatimArguments: true,
    });
  } else {
    res = spawnSync(binary, argv.slice(1), common);
  }
  return {
    status: res.status,
    stdout: trimOutput(res.stdout),
    stderr: trimOutput(res.stderr),
    error: res.error ? res.error.message : null,
  };
}

function auditArgs(tool, args) {
  if (tool === 'guard_write') {
    return { path: args?.path, bytes: typeof args?.content === 'string' ? Buffer.byteLength(args.content, 'utf8') : 0 };
  }
  if (tool === 'guard_patch') {
    return {
      path: args?.path,
      edits: Array.isArray(args?.edits) ? args.edits.length : 0,
      expectedSha256: args?.expectedSha256 ? 'set' : null,
    };
  }
  if (tool === 'guard_delete') {
    return { path: args?.path, expectedSha256: args?.expectedSha256 ? 'set' : null };
  }
  if (tool === 'guard_shell') return { command: args?.command, cwd: args?.cwd || null };
  if (tool === 'guard_commit') {
    return { messageLength: typeof args?.message === 'string' ? args.message.length : 0 };
  }
  return {};
}

function resolveAuditContext(explicit = null) {
  const runIdRaw = explicit?.runId ?? process.env.FLOW_KIT_RUNTIME_RUN_ID;
  const stepRaw = explicit?.step ?? process.env.FLOW_KIT_RUNTIME_STEP;
  const runId = typeof runIdRaw === 'string' && runIdRaw.trim() ? runIdRaw.trim() : null;
  const stepNum = stepRaw == null || stepRaw === '' ? null : Number(stepRaw);
  const step = Number.isInteger(stepNum) && stepNum > 0 ? stepNum : null;
  return { runId, step };
}

function auditCall(target, { role, tool, level, decision, reason, args, started, runId = null, step = null }) {
  try {
    recordMcpAudit(target, {
      role,
      server: GUARD_MCP_SERVER_NAME,
      tool,
      level,
      decision,
      reason,
      args: auditArgs(tool, args),
      durationMs: Date.now() - started,
      ...(runId ? { runId } : {}),
      ...(step ? { step } : {}),
    });
  } catch {
    /* 审计失败不改变动作结果；guard 主路径已在决策上 fail-closed */
  }
}

function authorize(target, role, tool, args) {
  const policyTool = POLICY_TOOL[tool];
  if (!policyTool) return { allowed: false, decision: 'DENIED_UNKNOWN_TOOL', reason: `unknown tool: ${tool}`, level: 'L3' };
  try {
    return evaluateMcpCall({ target, role, server: GUARD_MCP_SERVER_NAME, tool: policyTool, args });
  } catch (err) {
    return { allowed: false, decision: 'DENIED_POLICY_ERROR', reason: err.message || String(err), level: 'L3' };
  }
}

function guardWrite(target, args) {
  const relArg = String(args?.path || '').trim();
  if (!relArg) return { ok: false, reason: 'path is required' };
  const content = args?.content;
  if (typeof content !== 'string') return { ok: false, reason: 'content must be a string' };
  let abs;
  try {
    abs = resolveInsideTarget(target, relArg);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    return { ok: false, reason: `target is a directory: ${relArg}` };
  }
  const rel = path.relative(targetReal(target), abs).split(path.sep).join('/');
  const hook = runGuardHook(target, 'pre-write-check.cjs', {
    tool_name: 'Write',
    tool_input: { file_path: rel, content },
    cwd: target,
  });
  if (hook.decision !== 'allow') return { ok: false, decision: 'DENY', reason: hook.reason };
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.guard-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, abs);
  } catch (err) {
    return { ok: false, reason: `write failed: ${err.message}` };
  }
  return { ok: true, decision: 'ALLOW', path: rel, bytes: Buffer.byteLength(content, 'utf8') };
}

function sha256Text(text) {
  return createHash('sha256').update(text).digest('hex');
}

function guardPatch(target, args) {
  const relArg = String(args?.path || '').trim();
  if (!relArg) return { ok: false, reason: 'path is required' };
  const edits = Array.isArray(args?.edits) ? args.edits : [];
  if (!edits.length) return { ok: false, reason: 'edits must be a non-empty array' };
  let abs;
  try {
    abs = resolveInsideTarget(target, relArg);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    return { ok: false, reason: `file not found: ${relArg}` };
  }
  let current;
  try {
    current = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return { ok: false, reason: `read failed: ${err.message}` };
  }
  if (args?.expectedSha256 && sha256Text(current) !== String(args.expectedSha256)) {
    return { ok: false, reason: 'expectedSha256 does not match current file' };
  }
  let next = current;
  for (let index = 0; index < edits.length; index += 1) {
    const edit = edits[index] || {};
    const oldText = edit.oldText;
    const newText = edit.newText;
    if (typeof oldText !== 'string' || !oldText) return { ok: false, reason: `edits[${index}].oldText is required` };
    if (typeof newText !== 'string') return { ok: false, reason: `edits[${index}].newText must be a string` };
    const count = next.split(oldText).length - 1;
    if (count === 0) return { ok: false, reason: `edits[${index}].oldText not found` };
    if (!edit.replaceAll && count > 1) {
      return { ok: false, reason: `edits[${index}].oldText is ambiguous (${count} matches); pass replaceAll or a longer anchor` };
    }
    next = edit.replaceAll ? next.split(oldText).join(newText) : next.replace(oldText, newText);
  }
  if (next === current) return { ok: false, reason: 'edits produced no change' };
  const rel = path.relative(targetReal(target), abs).split(path.sep).join('/');
  const hook = runGuardHook(target, 'pre-write-check.cjs', {
    tool_name: 'Write',
    tool_input: { file_path: rel, content: next },
    cwd: target,
  });
  if (hook.decision !== 'allow') return { ok: false, decision: 'DENY', reason: hook.reason };
  try {
    const tmp = `${abs}.guard-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, next, 'utf8');
    fs.renameSync(tmp, abs);
  } catch (err) {
    return { ok: false, reason: `write failed: ${err.message}` };
  }
  return { ok: true, decision: 'ALLOW', path: rel, bytes: Buffer.byteLength(next, 'utf8'), edits: edits.length };
}

function guardDelete(target, args) {
  const relArg = String(args?.path || '').trim();
  if (!relArg) return { ok: false, reason: 'path is required' };
  let abs;
  try {
    abs = resolveInsideTarget(target, relArg);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  if (!fs.existsSync(abs)) return { ok: false, reason: `file not found: ${relArg}` };
  const stat = fs.statSync(abs);
  if (!stat.isFile()) return { ok: false, reason: `target is not a file: ${relArg}` };
  if (args?.expectedSha256) {
    let current;
    try {
      current = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      return { ok: false, reason: `read failed: ${err.message}` };
    }
    if (sha256Text(current) !== String(args.expectedSha256)) {
      return { ok: false, reason: 'expectedSha256 does not match current file' };
    }
  }
  const rel = path.relative(targetReal(target), abs).split(path.sep).join('/');
  const hook = runGuardHook(target, 'pre-write-check.cjs', {
    // pre-write-check 只对 edit/write 类工具名执行路径与执法面判定；删除复用写前门的
    // 路径保护层（内容判据因无 content 自然跳过），避免复制受保护路径清单。
    tool_name: 'Write',
    llm_tool_name: 'Delete',
    tool_input: { file_path: rel },
    cwd: target,
  });
  if (hook.decision !== 'allow') return { ok: false, decision: 'DENY', reason: hook.reason };
  try {
    fs.rmSync(abs);
  } catch (err) {
    return { ok: false, reason: `delete failed: ${err.message}` };
  }
  return { ok: true, decision: 'ALLOW', path: rel, bytes: stat.size };
}

function guardShell(target, args) {
  const command = String(args?.command || '').trim();
  if (!command) return { ok: false, reason: 'command is required' };
  let argv;
  try {
    argv = tokenizeCommandLine(command);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  let cwd = targetReal(target);
  if (args?.cwd) {
    try {
      cwd = resolveInsideTarget(target, args.cwd);
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }
  const hook = runGuardHook(target, 'pre-shell-check.cjs', {
    tool_name: 'Bash',
    tool_input: { command },
    cwd: target,
  });
  if (hook.decision !== 'allow') return { ok: false, decision: 'DENY', reason: hook.reason };
  const res = runCommand(argv, { cwd });
  const ok = res.status === 0 && !res.error;
  return {
    ok,
    decision: ok ? 'ALLOW' : 'EXEC_FAILED',
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    ...(res.error ? { error: res.error } : {}),
  };
}

function guardCommit(target, args) {
  const message = String(args?.message || '').trim();
  if (!message) return { ok: false, reason: 'message is required' };
  const hook = runGuardHook(target, 'pre-shell-check.cjs', {
    tool_name: 'Bash',
    tool_input: { command: `git commit -m ${JSON.stringify(message)}` },
    cwd: target,
  });
  if (hook.decision !== 'allow') return { ok: false, decision: 'DENY', reason: hook.reason };
  const res = runCommand(['git', 'commit', '-m', message], { cwd: targetReal(target) });
  const ok = res.status === 0 && !res.error;
  return {
    ok,
    decision: ok ? 'ALLOW' : 'GIT_FAILED',
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    ...(res.error ? { error: res.error } : {}),
  };
}

function guardStatus(target, role) {
  return {
    ok: true,
    role,
    target: targetReal(target),
    hooks: {
      write: fs.existsSync(path.join(RUNTIME_HOOKS, 'pre-write-check.cjs')),
      shell: fs.existsSync(path.join(RUNTIME_HOOKS, 'pre-shell-check.cjs')),
    },
  };
}

export function executeGuardCall(target, role, tool, args = {}, context = null) {
  const started = Date.now();
  const ctx = resolveAuditContext(context);
  const verdict = authorize(target, role, tool, args);
  if (!verdict.allowed) {
    auditCall(target, { role, tool, level: verdict.level, decision: verdict.decision, reason: verdict.reason, args, started, ...ctx });
    return { ok: false, decision: verdict.decision, reason: verdict.reason, level: verdict.level };
  }
  let result;
  try {
    if (tool === 'guard_write') result = guardWrite(target, args);
    else if (tool === 'guard_patch') result = guardPatch(target, args);
    else if (tool === 'guard_delete') result = guardDelete(target, args);
    else if (tool === 'guard_shell') result = guardShell(target, args);
    else if (tool === 'guard_commit') result = guardCommit(target, args);
    else if (tool === 'guard_status') result = guardStatus(target, role);
    else result = { ok: false, reason: `unknown tool: ${tool}` };
  } catch (err) {
    result = { ok: false, decision: 'GUARD_ERROR', reason: err.message || String(err) };
  }
  auditCall(target, {
    role,
    tool,
    level: verdict.level,
    decision: result.ok ? 'ALLOWED' : (result.decision || 'DENIED'),
    reason: result.reason || result.error || null,
    args,
    started,
    ...ctx,
  });
  return result;
}

// 引擎侧共享网关：runtime / MCP server 共用同一套策略、hook 与审计。
// quota：每次 run 的调用上限（maxCalls + 已用量 used）；用尽后 fail-closed 为 DENIED_QUOTA，
// 仍写审计行；每次调用（含被配额拒绝）都计数，避免“拒绝不算数”的绕过。
export function createGuardGateway({ target = process.cwd(), role = 'reviewer', quota = null, context = null } = {}) {
  const targetAbs = path.resolve(target);
  const limit = quota?.maxCalls == null ? null : Math.max(0, Math.floor(Number(quota.maxCalls)));
  let used = Math.max(0, Math.floor(Number(quota?.used) || 0));
  let denied = 0;
  let currentContext = context;
  return {
    target: targetAbs,
    role,
    usage: () => ({ maxCalls: limit, used, denied }),
    setContext: (next) => {
      currentContext = next;
    },
    call: (tool, args = {}, callContext = null) => {
      const ctx = resolveAuditContext(callContext || currentContext);
      if (limit != null && used >= limit) {
        used += 1;
        denied += 1;
        const reason = `guard quota exhausted: ${used}/${limit} calls`;
        auditCall(targetAbs, {
          role, tool, level: 'quota', decision: 'DENIED_QUOTA', reason, args, started: Date.now(), ...ctx,
        });
        return { ok: false, decision: 'DENIED_QUOTA', reason };
      }
      used += 1;
      return executeGuardCall(targetAbs, role, tool, args, ctx);
    },
  };
}

export function createGuardMcpServer({ target = process.cwd(), role = 'reviewer', version = null } = {}) {
  const targetAbs = path.resolve(target);
  const serverVersion = version || readKitVersion() || '1.0.0';
  const gateway = createGuardGateway({ target: targetAbs, role });

  async function handleRequest(request = {}) {
    const { id, method, params } = request;
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: GUARD_MCP_SERVER_NAME, version: serverVersion },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: GUARD_TOOLS } };
    }
    if (method === 'tools/call') {
      const tool = String(params?.name || '');
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const result = gateway.call(tool, args);
      return { jsonrpc: '2.0', id, result: textResult(result, !result.ok) };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
  }

  return { serverName: GUARD_MCP_SERVER_NAME, role, tools: GUARD_TOOLS, handleRequest };
}

export function serveGuardMcpStdio({
  target = process.cwd(),
  role = 'reviewer',
  input = process.stdin,
  output = process.stdout,
  version = null,
} = {}) {
  const server = createGuardMcpServer({ target, role, version });
  const send = (message) => output.write(`${JSON.stringify(message)}\n`);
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
