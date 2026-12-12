// 极简参数解析：--key value / --flag / --key=value；--agent / --stack 可重复。
// 演进子命令专属布尔开关（与 src/commands/evolution.mjs 共享单源，避免两处同步漂移）。
export const EVOLUTION_COMMAND_FLAGS = Object.freeze({
  timeline: ['list'],
  'shadow-run': ['clean', 'status', 'keep'],
  eval: ['benchmark', 'rubric', 'record'],
  evolve: ['propose'],
  'optimize-skill': ['extract', 'arbitrate', 'apply', 'dry-run', 'rollback', 'list-proposals'],
});

// 已知纯布尔开关闭集：紧邻位置参数（如 `remove-host --dry-run claude`、`gate --strict check`）时不吞后继 token。
export const BOOLEAN_FLAGS = new Set([
  'all', 'all-hosts', 'allow-network', 'approve', 'attest', 'auto-hosts',
  'badge', 'baseline', 'baseline-only', 'deep',
  'devcontainer', 'diff', 'dry-run', 'execute', 'explain-policy', 'fix',
  'force', 'git-config', 'guard', 'guard-mcp', 'guard-strict', 'gzip', 'h', 'hardened', 'help', 'hooks', 'hud',
  'init-ci', 'json', 'markdown', 'no-baseline', 'no-devcontainer', 'no-guard-mcp', 'no-guard-strict',
  'no-git-config', 'no-mcp', 'no-model-config', 'no-verify-lock', 'offline',
  'permissions', 'print-config', 'probe-models', 'reject', 'require-dag', 'require-guarantees', 'sandbox',
  'resume', 'staged', 'stats', 'strict', 'track-hosts', 'update', 'v', 'w', 'watch', 'with-commands',
  ...Object.values(EVOLUTION_COMMAND_FLAGS).flat(),
]);

// 同名双模开关按顶层命令消歧：
// --version 仅在 metrics 子命令取值；
// --summary 在 handoff 与 timeline 子命令取值；
// --status 在 timeline 子命令取值（shadow-run 下为纯布尔）；
// --run 在 workflow/pipeline test-impact 下为纯布尔执行开关，在 pipeline abort/step 下取 runId；
// --step 在 workflow/pipeline 下为纯布尔暂停开关（step/next/start 帮助文本即布尔），其余上下文取值。
// 命令 token 尚未出现时（开关前置），summary/status 按取值处理，恢复基线语义。
function isBooleanFlag(key, args) {
  if (key === 'version') return args._[0] !== 'metrics';
  if (key === 'summary' || key === 'status') {
    if (args._.length === 0) return false;
    if (key === 'summary') {
      const top = args._[0];
      const sub = args._[1];
      if (top === 'handoff' || top === 'timeline') return false;
      if ((top === 'workflow' || top === 'pipeline') && (sub === 'handoff' || sub === 'card' || sub === 'sheet')) return false;
      return true;
    }
    if (args._[0] === 'delivery') return false;
    return args._[0] !== 'timeline';
  }
  if (key === 'run') {
    const top = args._[0];
    const sub = args._[1];
    if ((top === 'workflow' || top === 'pipeline') && (sub === 'test-impact' || sub === 'impact-tests' || sub === 'test-target')) {
      return true;
    }
    return false;
  }
  if (key === 'step') {
    const top = args._[0];
    return top === 'workflow' || top === 'pipeline';
  }
  if (key === 'record') return args._[0] !== 'delivery';
  if (BOOLEAN_FLAGS.has(key)) return true;
  return false;
}

// 带值旗标缺值是用法错误，不能降级为布尔旗标（否则 --target 会把引擎装进当前目录）。
export const VALUE_FLAGS = new Set([
  'agent', 'agents', 'model', 'host-manifest', 'surface', 'stack', 'pack', 'repos',
  'target', 'lang', 'tier', 'ci', 'product', 'scaffold', 'profile', 'preset', 'bundle',
  'host', 'model-mode', 'api-port', 'web-port', 'name', 'out', 'output', 'format', 'days', 'months', 'gap',
  'since', 'algorithm', 'sbom', 'file', 'key', 'pubkey', 'sig', 'root',
  'rules', 'ref', 'remote', 'provider', 'server', 'role', 'tool', 'decision', 'limit',
  'tokens', 'type', 'mode', 'engine', 'network', 'image', 'user', 'skill', 'executor',
  'subdir', 'inherit', 'mcp', 'enforce', 'dataset', 'threshold', 'range',
  'native-run', 'workflow', 'script', 'ir', 'state', 'backend', 'path',
  'hosts', 'fixtures', 'command', 'exit-code', 'producer', 'report',
  'base', 'level', 'fallback', 'objective', 'token',
  'range-old', 'range-new', 'files', 'face', 'phase', 'prefix', 'run',
  'export-html', 'step', 'task', 'plan', 'max-steps', 'timeout', 'interval',
  'args', 'artifacts', 'assumptions', 'from', 'to', 'settings', 'hook-event', 'goal', 'verification',
  'max-cost', 'max-tokens', 'max-duration-ms', 'timeout-ms', 'code-index', 'verify-plan', 'guard-max-calls',
  'todos', 'summary', 'node', 'approver', 'comment', 'budget-tokens', 'budget-cost', 'budget-ms',
  'show-proposal', 'approve-proposal', 'reject-proposal',
  'write-matcher', 'shell-matcher', 'shell-tool', 'model-field', 'root-memory',
  'badge-out', 'badge-format', 'max-cfr', 'max-mttr', 'max-rework', 'min-pass-rate',
  'port', 'evidence', 'artifact', 'install-attest', 'proof', 'platform', 'event', 'commit', 'run-id',
  'env', 'deployment-id', 'actor', 'approval', 'reason', 'recorded-at', 'rollback-target',
  'record', 'error-rate', 'p95-latency-ms', 'availability', 'incident', 'window-start', 'window-end', 'observed-at',
  'on-degraded', 'on-insufficient-data', 'max-age-seconds', 'input', 'create-incident', 'incident-module', 'guard-role',
]);
// 解析结果不得覆盖解析器自身字段：--flags=x 会让 flag() 在字符串上调用 .has 抛 TypeError。
// agents / repos 是文档化旗标（解析时另行处理），其余内部数组字段不接受同名旗标。
const RESERVED_KEYS = new Set(['_', 'flags', 'models', 'hostManifests', 'surfaces', 'stacks', 'packs']);

function argError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// 已知旗标闭集（布尔 ∪ 取值 ∪ 双模）：不在其中的旗标收进 args.unknown，
// 由 main.mjs 提示到 stderr（开放旗标面，不硬拒）。
const KNOWN_FLAGS = new Set([
  ...BOOLEAN_FLAGS,
  ...VALUE_FLAGS,
  'version',
  'summary',
  'status',
  // 命令分发后由各子命令消费的旗标（经 flag()/flags.has() 读取，避免被未知旗标闸误杀）。
  'allow-dirty', 'break', 'circuit-break', 'clean', 'done', 'dual-review', 'en',
  'force-queue', 'heal', 'heterogeneous', 'interactive-gate', 'isolate',
  'keep-worktrees', 'list-proposals', 'lite', 'no-open', 'posture', 'record',
  'self-heal', 'sign', 'sync', 'violations', 'with-contracts', 'worktree',
  'full', 'verbose', 'module',
  'help', 'h', 'v',
]);

export function parseArgs(argv) {
  const args = { _: [], agents: [], models: [], hostManifests: [], surfaces: [], stacks: [], packs: [], repos: [], flags: new Set(), unknown: [] };
  const takeValue = (i, key) => {
    const next = argv[i + 1];
    if (next == null || (next.startsWith('--') && next !== '-')) {
      if (VALUE_FLAGS.has(key)) throw argError('MISSING_ARG', `flag --${key} requires a value`);
      return null;
    }
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) {
      if (args._.length === 0) args.commandIndex = i;
      args._.push(raw);
      continue;
    }
    const eq = raw.indexOf('=');
    if (eq >= 0) {
      const key = raw.slice(2, eq);
      if (RESERVED_KEYS.has(key)) throw argError('BAD_ARGS', `flag --${key} is reserved`);
      const value = raw.slice(eq + 1);
      if (VALUE_FLAGS.has(key) && value === '') throw argError('MISSING_ARG', `flag --${key} requires a value`);
      if (!KNOWN_FLAGS.has(key)) args.unknown.push(key);
      if (key === 'agent') args.agents.push(value);
      else if (key === 'model') args.models.push(value);
      else if (key === 'host-manifest') args.hostManifests.push(value);
      else if (key === 'surface') args.surfaces.push(value);
      else if (key === 'stack') args.stacks.push(value);
      else if (key === 'pack') args.packs.push(value);
      else if (key === 'repos') args.repos.push(value);
      else args[key] = value;
      continue;
    }
    const key = raw.slice(2);
    if (isBooleanFlag(key, args)) {
      // 布尔旗标后紧跟字面量 true/false 视为显式取值：`--flag false` 等价 `--flag=false`，
      // 否则 'false' 会被误收为位置参数。
      const next = argv[i + 1];
      if (next === 'true' || next === 'false') {
        i += 1;
        if (next === 'true') args.flags.add(key);
      } else {
        args.flags.add(key);
      }
      continue;
    }
    if (!KNOWN_FLAGS.has(key)) args.unknown.push(key);
    if (RESERVED_KEYS.has(key)) throw argError('BAD_ARGS', `flag --${key} is reserved`);
    const value = takeValue(i, key);
    if (value != null) {
      if (key === 'agent') args.agents.push(value);
      else if (key === 'model') args.models.push(value);
      else if (key === 'host-manifest') args.hostManifests.push(value);
      else if (key === 'surface') args.surfaces.push(value);
      else if (key === 'stack') args.stacks.push(value);
      else if (key === 'pack') args.packs.push(value);
      else if (key === 'repos') args.repos.push(value);
      else if (key === 'verification') {
        args.verifications = [...(args.verifications || []), value];
        args.verification = args.verifications[0];
      } else args[key] = value;
      i += 1;
      // --repos ./api ./web：收集到下一个 --flag 为止
      if (key === 'repos') {
        while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          args.repos.push(argv[i + 1]);
          i += 1;
        }
      }
    } else {
      args.flags.add(key);
    }
  }
  // --agents a,b,c
  if (typeof args.agents === 'string') args.agents = args.agents.split(',');
  args.agents = args.agents.flatMap((a) => String(a).split(',')).map((a) => a.trim()).filter(Boolean);
  args.surfaces = (Array.isArray(args.surfaces) ? args.surfaces : [])
    .flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean);
  args.packs = (Array.isArray(args.packs) ? args.packs : [])
    .flatMap((p) => String(p).split(',')).map((p) => p.trim()).filter(Boolean);
  // --stack a,b / --stack a --stack b：收集为保序数组；主栈 = 首个声明值（旧消费点 args.stack 继续可用）
  args.stacks = (Array.isArray(args.stacks) ? args.stacks : [args.stacks].filter(Boolean))
    .flatMap((s) => String(s).split(',')).map((s) => s.trim()).filter(Boolean);
  args.stack = args.stacks[0];
  return args;
}

export function flag(args, name) {
  return args.flags.has(name) || args[name] === true || args[name] === 'true';
}
