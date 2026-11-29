import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { makeT, LANGUAGES } from '../i18n.mjs';
import {
  KIT_ROOT,
  RUNTIME_ROOT,
  RUNTIME_SCRIPTS,
  RUNTIME_HOOKS,
} from '../install/runtime-paths.mjs';
import { parseHookSpec, findHookDrift } from '../install/hooks.mjs';
import { HOSTS, hostTargetRel } from '../hosts/registry.mjs';
import { isGitRepo, readLocalHooksPath } from '../git/config.mjs';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function resolveRuntimeRoot({ root, cwd = process.cwd(), env = process.env } = {}) {
  const explicit = root || env.FLOW_KIT_PROJECT_ROOT;
  if (explicit) {
    const abs = path.resolve(explicit);
    if (!fs.existsSync(abs)) {
      const err = new Error(`runtime root not found: ${abs}`);
      err.code = 'TARGET_MISSING';
      throw err;
    }
    return abs;
  }
  let dir = path.resolve(cwd);
  while (true) {
    if (fs.existsSync(path.join(dir, '.agents'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(cwd);
}

// 语义与 runtime.mjs 的同名权威版本一致；本地副本是因为 hook.mjs 与 runtime.mjs
// 相互 import 会成环，不能抽成共享模块（架构收敛另行决策）。
export function resolveRuntimeHook(name, dir = RUNTIME_HOOKS) {
  const raw = String(name || '');
  const base = raw.replace(/\.(cjs|mjs)$/, '');
  if (!NAME_RE.test(base)) {
    const err = new Error(`invalid runtime hook: ${name}`);
    err.code = 'UNKNOWN_HOOK';
    throw err;
  }
  const candidates = raw.endsWith('.cjs') || raw.endsWith('.mjs')
    ? [path.join(dir, raw)]
    : [path.join(dir, `${base}.cjs`), path.join(dir, `${base}.mjs`)];
  const file = candidates.find((candidate) => fs.existsSync(candidate));
  if (!file) {
    const err = new Error(`unknown runtime hook: ${base}`);
    err.code = 'UNKNOWN_HOOK';
    throw err;
  }
  return file;
}

export function listRuntime(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(ext) && !entry.name.endsWith('.test.mjs'))
    .map((entry) => entry.name.slice(0, -ext.length))
    .sort();
}

export function runChild({ file, target, args }) {
  const result = spawnSync(process.execPath, [file, ...args], {
    cwd: target,
    stdio: 'inherit',
    windowsHide: true,
    env: {
      ...process.env,
      FLOW_KIT_PROJECT_ROOT: target,
      FLOW_KIT_RUNTIME_ROOT: RUNTIME_ROOT,
      FLOW_KIT_RUNTIME_SCRIPTS: RUNTIME_SCRIPTS,
      FLOW_KIT_RUNTIME_HOOKS: RUNTIME_HOOKS,
    },
  });
  if (result.error) {
    const err = new Error(`runtime command failed: ${result.error.message}`);
    err.code = 'IO';
    throw err;
  }
  return typeof result.status === 'number' ? result.status : 1;
}

function usageError(message, key = 'MISSING_ARG') {
  const err = new Error(message);
  err.code = key;
  return err;
}

function parseLang(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--lang' && argv[i + 1]) return String(argv[i + 1]);
    if (arg.startsWith('--lang=')) return arg.slice('--lang='.length);
  }
  return 'zh-CN';
}

const SUBCOMMANDS = new Set(['list', 'check', 'status', 'test', 'run', 'help']);

export function parseHookArgs(argv) {
  const out = {
    subcommand: null,
    name: null,
    root: null,
    target: null,
    json: false,
    strict: false,
    list: false,
    help: false,
    lang: null,
    command: null,
    file: null,
    input: null,
    rest: [],
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') {
      const rest = argv.slice(i + 1);
      if (out.name) {
        out.rest.push(...rest);
      } else if (rest.length) {
        out.name = rest[0];
        out.rest.push(...rest.slice(1));
      }
      break;
    }
    if (arg === '--root' && argv[i + 1]) { out.root = argv[++i]; i += 1; continue; }
    if (arg.startsWith('--root=')) { out.root = arg.slice('--root='.length); i += 1; continue; }
    if (arg === '--target' && argv[i + 1]) { out.target = argv[++i]; i += 1; continue; }
    if (arg.startsWith('--target=')) { out.target = arg.slice('--target='.length); i += 1; continue; }
    // 透传契约（对齐 runtime.mjs parseRuntimeArgs）：直执行与 run 子命令下，名字一旦确定，
    // 其后所有参数原样进 rest 交给 hook 适配器（含 --json 等入口已知旗标），
    // 仅 --root/--target 例外仍由入口消费（等价于入口注入项目根）。
    if ((out.subcommand === null || out.subcommand === 'run') && out.name) {
      out.rest.push(arg);
      i += 1;
      continue;
    }
    if (arg === '--command' && argv[i + 1]) { out.command = argv[++i]; i += 1; continue; }
    if (arg.startsWith('--command=')) { out.command = arg.slice('--command='.length); i += 1; continue; }
    if (arg === '--file' && argv[i + 1]) { out.file = argv[++i]; i += 1; continue; }
    if (arg.startsWith('--file=')) { out.file = arg.slice('--file='.length); i += 1; continue; }
    if (arg === '--input' && argv[i + 1]) { out.input = argv[++i]; i += 1; continue; }
    if (arg.startsWith('--input=')) { out.input = arg.slice('--input='.length); i += 1; continue; }
    if (arg === '--json') { out.json = true; i += 1; continue; }
    if (arg === '--strict') { out.strict = true; i += 1; continue; }
    if (arg === '--list') { out.list = true; i += 1; continue; }
    if (arg === '--help' || arg === '-h') { out.help = true; i += 1; continue; }
    if (arg === '--lang' && argv[i + 1]) { out.lang = argv[++i]; i += 1; continue; }
    if (arg.startsWith('--lang=')) { out.lang = arg.slice('--lang='.length); i += 1; continue; }

    if (!out.subcommand && !out.name) {
      if (SUBCOMMANDS.has(arg)) {
        out.subcommand = arg;
        if (arg === 'help') out.help = true;
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) {
        const err = new Error(`unknown option: ${arg}`);
        err.code = 'MISSING_ARG';
        throw err;
      }
      out.name = arg;
      i += 1;
      continue;
    }

    if ((out.subcommand === 'run' || out.subcommand === 'test') && !out.name) {
      if (!arg.startsWith('-')) {
        out.name = arg;
        i += 1;
        continue;
      }
    }

    if (arg.startsWith('-')) {
      const err = new Error(`unknown option: ${arg}`);
      err.code = 'MISSING_ARG';
      throw err;
    }

    out.rest.push(arg);
    i += 1;
  }

  return out;
}

export function readProjectGates(target) {
  const projectFile = path.join(target, '.agents', 'hooks', 'gates.json');
  const runtimeFile = path.join(RUNTIME_HOOKS, 'gates.json');
  const file = fs.existsSync(projectFile) ? projectFile : runtimeFile;
  if (!fs.existsSync(file)) {
    return { file: null, raw: '', data: null, spec: null };
  }
  const raw = fs.readFileSync(file, 'utf8');
  let data = null;
  try {
    data = JSON.parse(raw);
  } catch {
    // ignore parse error
  }
  const spec = data ? parseHookSpec(raw) : null;
  return { file, raw, data, spec };
}

export function hookList({ target = process.cwd(), json = false, legacyList = false, t }) {
  const names = listRuntime(RUNTIME_HOOKS, '.cjs');
  const extra = listRuntime(RUNTIME_HOOKS, '.mjs');
  const allAdapters = [...new Set([...names, ...extra])].sort();

  if (legacyList) {
    for (const name of allAdapters) console.log(name);
    return 0;
  }

  const { file: gatesFile, spec } = readProjectGates(target);
  const hooks = spec || [];

  if (json) {
    console.log(JSON.stringify({
      ok: true,
      target,
      gatesFile,
      hooks,
      adapters: allAdapters,
    }, null, 2));
    return 0;
  }

  console.log(`${t('hook.listHeaderGates')} (${gatesFile || 'none'})\n`);
  const colId = 18;
  const colEvent = 14;
  const colTool = 10;
  const colTimeout = 9;
  console.log(`${'ID'.padEnd(colId)}${'EVENT'.padEnd(colEvent)}${'TOOL'.padEnd(colTool)}${'TIMEOUT'.padEnd(colTimeout)}DESCRIPTION`);
  console.log('-'.repeat(80));
  for (const h of hooks) {
    const id = String(h.id || h.tool || '').padEnd(colId);
    const ev = String(h.event || '').padEnd(colEvent);
    const tl = String(h.tool || '').padEnd(colTool);
    const tm = `${h.timeout ?? '-'}s`.padEnd(colTimeout);
    const desc = h.statusMessage || h.name || h.script || '';
    console.log(`${id}${ev}${tl}${tm}${desc}`);
  }

  console.log(`\n${t('hook.listHeaderAdapters')}`);
  console.log('-'.repeat(80));
  console.log(allAdapters.join(', '));
  return 0;
}

export function hookCheck({ target = process.cwd(), strict = false, json = false, t }) {
  const checks = [];
  const projectFile = path.join(target, '.agents', 'hooks', 'gates.json');
  const hasProjectGates = fs.existsSync(projectFile);

  // 1. gates.spec
  if (!hasProjectGates) {
    checks.push({
      name: 'gates.spec',
      pass: false,
      warn: false,
      message: t('hook.checkGatesMissing', { path: '.agents/hooks/gates.json' }),
    });
  } else {
    try {
      const raw = fs.readFileSync(projectFile, 'utf8');
      // JSON.parse 只留校验副作用：非法 JSON 由 catch 上报 checkGatesJsonError。
      JSON.parse(raw);
      const spec = parseHookSpec(raw);
      if (!spec || !spec.length) {
        checks.push({
          name: 'gates.spec',
          pass: false,
          warn: false,
          message: t('hook.checkGatesInvalidSpec'),
        });
      } else {
        checks.push({
          name: 'gates.spec',
          pass: true,
          warn: false,
          message: t('hook.checkGatesValid', { count: spec.length }),
        });
      }
    } catch (e) {
      checks.push({
        name: 'gates.spec',
        pass: false,
        warn: false,
        message: `${t('hook.checkGatesJsonError')}: ${e.message}`,
      });
    }
  }

  // 2. hooks.scripts
  const { spec } = readProjectGates(target);
  if (spec && spec.length) {
    const missing = [];
    for (const h of spec) {
      const projPath = path.join(target, h.script);
      const scriptBase = path.basename(h.script);
      const runPath = path.join(RUNTIME_HOOKS, scriptBase);
      if (!fs.existsSync(projPath) && !fs.existsSync(runPath)) {
        missing.push(h.script);
      }
    }
    if (missing.length) {
      checks.push({
        name: 'hooks.scripts',
        pass: false,
        warn: false,
        message: t('hook.checkScriptsMissing', { list: missing.join(', ') }),
      });
    } else {
      checks.push({
        name: 'hooks.scripts',
        pass: true,
        warn: false,
        message: t('hook.checkScriptsValid', { count: spec.length }),
      });
    }
  }

  // 3. permissions.policy
  const { data: gatesData } = readProjectGates(target);
  if (gatesData) {
    const allowCount = Array.isArray(gatesData.allow) ? gatesData.allow.length : 0;
    const denyCount = Array.isArray(gatesData.deny) ? gatesData.deny.length : 0;
    const askCount = Array.isArray(gatesData.ask) ? gatesData.ask.length : 0;
    if (allowCount > 0 && denyCount > 0) {
      checks.push({
        name: 'permissions.policy',
        pass: true,
        warn: false,
        message: t('hook.checkPermissionsValid', { allow: allowCount, deny: denyCount, ask: askCount }),
      });
    } else {
      checks.push({
        name: 'permissions.policy',
        pass: false,
        warn: true,
        message: t('hook.checkPermissionsEmpty'),
      });
    }
  }

  // 4. hosts.wiring
  const hostEntries = Object.entries(HOSTS).filter(([, h]) => h?.hooks?.events && h?.hooks?.file);
  let wiredHosts = 0;
  let driftedHosts = 0;
  const hostDetails = [];

  for (const [hostId, hostCfg] of hostEntries) {
    const rel = hostTargetRel(hostId, hostCfg.hooks.file);
    const abs = path.join(target, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const root = JSON.parse(fs.readFileSync(abs, 'utf8'));
      if (spec) {
        const drift = findHookDrift(root, spec, hostCfg.hooks.events);
        if (drift.missing.length) {
          driftedHosts += 1;
          hostDetails.push(`${hostId} (${rel}: missing ${drift.missing.join(', ')})`);
        } else {
          wiredHosts += 1;
        }
      }
    } catch {
      driftedHosts += 1;
      hostDetails.push(`${hostId} (${rel}: invalid json)`);
    }
  }

  if (driftedHosts > 0) {
    checks.push({
      name: 'hosts.wiring',
      pass: false,
      warn: false,
      message: t('hook.checkHostsDrift', { details: hostDetails.join('; ') }),
    });
  } else if (wiredHosts > 0) {
    checks.push({
      name: 'hosts.wiring',
      pass: true,
      warn: false,
      message: t('hook.checkHostsWired', { count: wiredHosts }),
    });
  } else {
    checks.push({
      name: 'hosts.wiring',
      pass: true,
      warn: true,
      message: t('hook.checkHostsNone'),
    });
  }

  // 5. githooks.wiring
  const gitHooksDir = path.join(target, '.githooks');
  const hasGitHooks = fs.existsSync(gitHooksDir);
  const isGit = isGitRepo(target);
  if (!isGit && !hasGitHooks) {
    checks.push({
      name: 'githooks.wiring',
      pass: true,
      warn: true,
      message: t('hook.checkGitHooksNone'),
    });
  } else if (hasGitHooks) {
    const hooksPath = isGit ? readLocalHooksPath(target) : null;
    const isWired = hooksPath === '.githooks';
    checks.push({
      name: 'githooks.wiring',
      pass: isWired || !isGit,
      warn: isGit && !isWired,
      message: isGit && !isWired
        ? t('hook.checkGitHooksNotConfigured')
        : t('hook.checkGitHooksOk'),
    });
  } else {
    checks.push({
      name: 'githooks.wiring',
      pass: false,
      warn: true,
      message: t('hook.checkGitHooksMissingDir'),
    });
  }

  const total = checks.length;
  const passed = checks.filter((c) => c.pass).length;
  const failed = checks.filter((c) => !c.pass && !c.warn).length;
  const warnings = checks.filter((c) => c.warn).length;
  const ok = failed === 0 && (!strict || warnings === 0);

  if (json) {
    console.log(JSON.stringify({
      ok,
      target,
      checks,
      summary: { total, passed, failed, warnings },
    }, null, 2));
    return ok ? 0 : 1;
  }

  console.log(`${t('hook.checkHeader', { target })}\n`);
  for (const c of checks) {
    const tag = !c.pass ? '[FAIL]' : (c.warn ? '[WARN]' : '[OK]');
    console.log(`${tag} ${c.name}: ${c.message}`);
  }
  console.log(`\n${t('hook.checkSummary', { total, passed, failed, warnings })}`);
  return ok ? 0 : 1;
}

export function hookStatus({ target = process.cwd(), json = false, t, lang = 'zh-CN' }) {
  const { file: gatesFile, data: gatesData, spec } = readProjectGates(target);
  const allow = Array.isArray(gatesData?.allow) ? gatesData.allow.length : 0;
  const deny = Array.isArray(gatesData?.deny) ? gatesData.deny.length : 0;
  const ask = Array.isArray(gatesData?.ask) ? gatesData.ask.length : 0;
  const hardenedDeny = Array.isArray(gatesData?.hardened?.deny) ? gatesData.hardened.deny.length : 0;
  const exempt = Array.isArray(gatesData?.exempt) ? gatesData.exempt.length : 0;

  const permissions = { allow, deny, ask, hardenedDeny, exempt };
  const hooks = (spec || []).map((h) => ({
    id: h.id,
    event: h.event,
    tool: h.tool,
    timeout: h.timeout,
    statusMessage: h.statusMessage,
  }));

  const gitHooksDir = path.join(target, '.githooks');
  const isGit = isGitRepo(target);
  const gitHooks = {
    installed: fs.existsSync(gitHooksDir),
    hooksPath: isGit ? readLocalHooksPath(target) : null,
  };

  const wiredHosts = [];
  for (const [hostId, hostCfg] of Object.entries(HOSTS)) {
    if (!hostCfg?.hooks?.file) continue;
    const rel = hostTargetRel(hostId, hostCfg.hooks.file);
    if (fs.existsSync(path.join(target, rel))) {
      wiredHosts.push({ host: hostId, file: rel });
    }
  }

  if (json) {
    console.log(JSON.stringify({
      ok: true,
      target,
      gatesFile,
      permissions,
      hooks,
      hosts: wiredHosts,
      gitHooks,
    }, null, 2));
    return 0;
  }

  console.log(`${t('hook.statusHeader', { target })}\n`);
  // 状态行的兜底碎片不进 locale 文件，按 lang 三元化（不新增键）；en 提升至两行共用。
  const en = lang === 'en';
  console.log(`  ${t('hook.statusGatesFile')}: ${gatesFile || (en ? 'none' : '无')}`);
  console.log(`  ${t('hook.statusPermissions')}: allow: ${allow}, deny: ${deny}, ask: ${ask}, hardenedDeny: ${hardenedDeny}, exempt: ${exempt}`);
  console.log(`  ${t('hook.statusHooksCount')}: ${hooks.length}`);
  for (const h of hooks) {
    console.log(`    - ${h.id} (${h.event}/${h.tool}, ${h.timeout || 0}s): ${h.statusMessage || ''}`);
  }
  console.log(`  ${t('hook.statusWiredHosts')}: ${wiredHosts.map((h) => h.host).join(', ') || (en ? 'none' : '无')}`);
  // githooks 接线行的三个状态碎片同口径三元化。
  console.log(`  ${t('hook.statusGitHooks')}: ${gitHooks.installed ? (en ? '.githooks installed' : '已接线 .githooks') : (en ? 'none' : '无')} (core.hooksPath: ${gitHooks.hooksPath || (en ? 'not set' : '未设置')})`);
  return 0;
}

export function hookTest({
  target = process.cwd(),
  name,
  command,
  file,
  input,
  json = false,
  t,
}) {
  let hookName = name;
  if (!hookName && command) hookName = 'pre-shell-check';
  if (!hookName && file) hookName = 'pre-write-check';

  if (!hookName) {
    throw usageError(t('hook.missingTestTarget'), 'MISSING_ARG');
  }

  const hookFile = resolveRuntimeHook(hookName);

  let payload = null;
  let testType = 'generic';

  // 显式 --input 优先：带 shell/write 名字的 hook 也允许直接注入原始 payload，
  // 否则按名字嗅探的分支会把 --input 静默吞掉。
  if (input) {
    try {
      payload = JSON.parse(input);
    } catch {
      payload = input;
    }
  } else if (command || hookName.includes('shell')) {
    testType = 'shell';
    const cmd = command || 'npm test';
    payload = {
      tool_name: 'Bash',
      tool_input: { command: cmd },
      cwd: target,
    };
  } else if (file || hookName.includes('write')) {
    testType = 'write';
    const fPath = file || '.agents/hooks/gates.json';
    payload = {
      tool_name: 'Write',
      tool_input: { file_path: fPath },
      cwd: target,
    };
  } else {
    payload = {};
  }

  const inputStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const result = spawnSync(process.execPath, [hookFile], {
    cwd: target,
    input: inputStr,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      FLOW_KIT_PROJECT_ROOT: target,
      FLOW_KIT_RUNTIME_ROOT: RUNTIME_ROOT,
      FLOW_KIT_RUNTIME_HOOKS: RUNTIME_HOOKS,
    },
  });

  let decision = 'allow';
  let reason = '';
  if (result.stdout && result.stdout.trim()) {
    try {
      const parsed = JSON.parse(result.stdout);
      decision = parsed.hookSpecificOutput?.permissionDecision || 'allow';
      reason = parsed.hookSpecificOutput?.permissionDecisionReason || parsed.hookSpecificOutput?.permissionReason || '';
    } catch {
      // ignore
    }
  }

  // spawn 失败（进程没跑起来或无退出码）不得报成 ALLOW：审计工具须显式标错并退出 1。
  const spawnFailed = Boolean(result.error) || result.status === null;
  if (spawnFailed) {
    decision = 'error';
    reason = result.error?.message || 'hook process did not exit normally';
  }

  if (json) {
    console.log(JSON.stringify({
      ok: !spawnFailed,
      hook: hookName,
      type: testType,
      target,
      input: payload,
      decision,
      reason,
      exitCode: result.status,
    }, null, 2));
    return result.status === 0 ? 0 : 1;
  }

  console.log(`${t('hook.testHeader')}\n`);
  console.log(`  Hook: ${hookName}`);
  console.log(`  Type: ${testType}`);
  if (testType === 'shell') {
    console.log(`  Command: ${payload.tool_input?.command}`);
  } else if (testType === 'write') {
    console.log(`  File: ${payload.tool_input?.file_path}`);
  }
  console.log(`  Decision: ${decision.toUpperCase()}`);
  if (reason) {
    console.log(`  Reason: ${reason}`);
  }
  return result.status === 0 ? 0 : 1;
}

export function hookRun({ target = process.cwd(), name, args = [], t = makeT('zh-CN') }) {
  if (!name) {
    const err = new Error(t('runtime.missingName'));
    err.code = 'MISSING_ARG';
    throw err;
  }
  const file = resolveRuntimeHook(name);
  return runChild({ file, target, args });
}

export function hookCommand(argv) {
  const requestedLang = parseLang(argv);
  const lang = LANGUAGES.includes(requestedLang) ? requestedLang : 'zh-CN';
  const t = makeT(lang);
  const opts = parseHookArgs(argv);

  if (opts.help) {
    console.log(t('runtime.hookUsage'));
    return 0;
  }

  if (opts.list && (!opts.subcommand || opts.subcommand === 'list')) {
    if (!opts.json && !opts.subcommand) {
      return hookList({ legacyList: true, t });
    }
  }

  if (opts.subcommand === 'list') {
    const target = resolveRuntimeRoot({ root: opts.root || opts.target });
    return hookList({ target, json: opts.json, t });
  }

  if (opts.subcommand === 'check') {
    const target = resolveRuntimeRoot({ root: opts.root || opts.target });
    return hookCheck({ target, strict: opts.strict, json: opts.json, t });
  }

  if (opts.subcommand === 'status') {
    const target = resolveRuntimeRoot({ root: opts.root || opts.target });
    return hookStatus({ target, json: opts.json, t, lang });
  }

  if (opts.subcommand === 'test') {
    const target = resolveRuntimeRoot({ root: opts.root || opts.target });
    return hookTest({
      target,
      name: opts.name,
      command: opts.command,
      file: opts.file,
      input: opts.input,
      json: opts.json,
      t,
    });
  }

  if (opts.subcommand === 'run' || (!opts.subcommand && opts.name)) {
    const target = resolveRuntimeRoot({ root: opts.root || opts.target });
    return hookRun({ target, name: opts.name, args: opts.rest, t });
  }

  throw usageError(t('runtime.missingName'), 'MISSING_ARG');
}
