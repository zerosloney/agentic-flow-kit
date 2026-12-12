import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, flag, BOOLEAN_FLAGS, VALUE_FLAGS } from './args.mjs';
import { makeT, LANGUAGES } from '../i18n.mjs';
import { loadExternalHosts } from '../hosts/external.mjs';
import { STACKS } from '../install/profiles.mjs';
// KIT_ROOT 取自零依赖的 runtime-paths.mjs（与 doctor/evolution 同源），避免为读 package.json 版本号
// 而把 plan.mjs 的整条静态依赖链（apply/permissions/render/skills…）拉进 --version 路径。
import { KIT_ROOT } from '../install/runtime-paths.mjs';

const SUPPORTED_LANGS = new Set(LANGUAGES);

// 顶层命令全集（run/hook 在 parseArgs 前分派，help 在短路块处理），unknown command 时提示候选。
const COMMANDS = [
  'install', 'add-host', 'upgrade', 'adopt', 'prune', 'remove-host', 'uninstall',
  'doctor', 'delivery', 'adopt-ci', 'diff', 'status', 'workspace', 'platform', 'devcontainer', 'add-skill', 'remove-skill',
  'skills', 'new-host', 'explain', 'docs', 'list-hosts', 'policy', 'bundle', 'sbom',
  'keygen', 'sign', 'verify-sig', 'handoff', 'mcp', 'metrics', 'arch', 'sandbox',
  'gate', 'ci', 'hud', 'govern', 'rules', 'timeline', 'shadow-run', 'eval', 'evolve', 'optimize-skill', 'runtime', 'wiki', 'workflow', 'pipeline', 'run', 'hook', 'help',
];

// 命令表：每个命令的处理器按需 import()，短命令（--version / help / hook）不再解析 DAG 引擎、
// 治理探针等重模块。evolution 四命令共用一个模块，按名取导出。
// 第三项 `withLang` 精确复现原 switch 各分支传入的参数集：true 传 { args, t, lang }，
// false 只传 { args, t }（多传 lang 对只解构 { args, t } 的命令无害，但保持逐分支等价）。
const COMMAND_TABLE = {
  install: ['install', 'installCommand', true],
  'add-host': ['add-host', 'addHostCommand', true],
  upgrade: ['upgrade', 'upgradeCommand', true],
  adopt: ['adopt', 'adoptCommand', false],
  prune: ['prune', 'pruneCommand', false],
  'remove-host': ['remove-host', 'removeHostCommand', false],
  uninstall: ['remove-host', 'uninstallCommand', false],
  doctor: ['doctor', 'doctorCommand', true],
  delivery: ['delivery', 'deliveryCommand', true],
  'adopt-ci': ['adopt-ci', 'adoptCiCommand', true],
  diff: ['diff', 'diffCommand', false],
  status: ['diff', 'statusCommand', false],
  workspace: ['workspace', 'workspaceCommand', false],
  platform: ['platform', 'platformCommand', false],
  devcontainer: ['devcontainer', 'devcontainerCommand', false],
  'add-skill': ['skills', 'addSkillCommand', true],
  'remove-skill': ['skills', 'removeSkillCommand', false],
  skills: ['skills', 'skillsCommand', true],
  'new-host': ['new-host', 'newHostCommand', false],
  explain: ['explain', 'explainCommand', false],
  docs: ['docs', 'docsCommand', true],
  'list-hosts': ['list-hosts', 'listHostsCommand', true],
  policy: ['policy', 'policyCommand', false],
  bundle: ['bundle', 'bundleCommand', false],
  sbom: ['sbom', 'sbomCommand', false],
  keygen: ['notary', 'keygenCommand', false],
  sign: ['notary', 'signCommand', false],
  'verify-sig': ['notary', 'verifySigCommand', false],
  handoff: ['handoff', 'handoffCommand', false],
  mcp: ['mcp', 'mcpCommand', true],
  metrics: ['metrics', 'metricsCommand', false],
  arch: ['arch', 'archCommand', false],
  sandbox: ['sandbox', 'sandboxCommand', false],
  gate: ['gate', 'gateCommand', true],
  ci: ['gate', 'ciCommand', true],
  hud: ['hud', 'hudCommand', true],
  govern: ['govern', 'governCommand', true],
  rules: ['rules', 'rulesCommand', true],
  timeline: ['evolution', 'timelineCommand', true],
  'shadow-run': ['evolution', 'shadowRunCommand', true],
  eval: ['evolution', 'evalCommand', true],
  evolve: ['evolution', 'evolveCommand', true],
  'optimize-skill': ['evolution', 'optimizeSkillCommand', true],
  runtime: ['hybrid-runtime', 'runtimeCommand', true],
  wiki: ['wiki', 'wikiCommand', true],
  workflow: ['workflow', 'workflowCommand', true],
  pipeline: ['workflow', 'workflowCommand', true],
};

// 各命令模块的加载器。用无插值的静态字符串 import()，使 arch-guard（kit-architecture 守卫的
// 依赖图来源）能解析出每条 cli → commands 边并做分层/循环检测；带插值的模板字面量会被归入
// unresolved 而脱离守卫视野。
const MODULE_LOADERS = {
  'install': () => import('../commands/install.mjs'),
  'add-host': () => import('../commands/add-host.mjs'),
  'upgrade': () => import('../commands/upgrade.mjs'),
  'adopt': () => import('../commands/adopt.mjs'),
  'prune': () => import('../commands/prune.mjs'),
  'remove-host': () => import('../commands/remove-host.mjs'),
  'doctor': () => import('../commands/doctor.mjs'),
  'delivery': () => import('../commands/delivery.mjs'),
  'adopt-ci': () => import('../commands/adopt-ci.mjs'),
  'diff': () => import('../commands/diff.mjs'),
  'workspace': () => import('../commands/workspace.mjs'),
  'platform': () => import('../commands/platform.mjs'),
  'devcontainer': () => import('../commands/devcontainer.mjs'),
  'skills': () => import('../commands/skills.mjs'),
  'new-host': () => import('../commands/new-host.mjs'),
  'explain': () => import('../commands/explain.mjs'),
  'docs': () => import('../commands/docs.mjs'),
  'list-hosts': () => import('../commands/list-hosts.mjs'),
  'policy': () => import('../commands/policy.mjs'),
  'bundle': () => import('../commands/bundle.mjs'),
  'sbom': () => import('../commands/sbom.mjs'),
  'notary': () => import('../commands/notary.mjs'),
  'handoff': () => import('../commands/handoff.mjs'),
  'mcp': () => import('../commands/mcp.mjs'),
  'metrics': () => import('../commands/metrics.mjs'),
  'arch': () => import('../commands/arch.mjs'),
  'sandbox': () => import('../commands/sandbox.mjs'),
  'gate': () => import('../commands/gate.mjs'),
  'hud': () => import('../commands/hud.mjs'),
  'govern': () => import('../commands/govern.mjs'),
  'rules': () => import('../commands/rules.mjs'),
  'evolution': () => import('../commands/evolution.mjs'),
  'hybrid-runtime': () => import('../commands/hybrid-runtime.mjs'),
  'wiki': () => import('../commands/wiki.mjs'),
  'workflow': () => import('../commands/workflow.mjs'),
};

async function loadModule(name) {
  return MODULE_LOADERS[name]();
}

async function loadHandler(command) {
  const [mod, name] = COMMAND_TABLE[command];
  const exports = await loadModule(mod);
  return exports[name];
}

function normalizeLang(input) {
  const lang = String(input || 'zh-CN');
  if (!SUPPORTED_LANGS.has(lang)) {
    const err = new Error(`unsupported language: ${lang}`);
    err.code = 'BAD_LANG';
    throw err;
  }
  return lang;
}

// 前置旗标（如 `--lang en hook list`）时 argv[0] 是旗标，run/hook 的早期分派失明，
// 落到 switch default 误报 unknown command。用 args.mjs 的旗标表扫过前置旗标找命令词；
// 命中 run/hook 时摘除命令词、其余原样交给 runtime 解析器（其自带 --lang/--root/--target
// 入口选项语义，前置旗标因此不丢语义）。--help/--h/--version 前置是入口级请求，不劫持；
// 未知旗标/首个位置参数不是 run/hook 时返回 null 走常规 parseArgs 路径（保持原行为）。
function findRuntimeDispatch(argv) {
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === 'run' || arg === 'hook') return { kind: arg, index: i };
    if (!arg.startsWith('--')) return null; // 单旗杠 token 是位置参数；非 run/hook 即常规路径
    if (arg === '--help' || arg === '--h' || arg === '--v' || arg === '--version') return null;
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (eq >= 0) {
      if (!VALUE_FLAGS.has(key)) return null;
      i += 1; // = 形自含值
      continue;
    }
    if (VALUE_FLAGS.has(key)) { i += 2; continue; }
    if (BOOLEAN_FLAGS.has(key)) { i += 1; continue; }
    return null;
  }
  return null;
}

async function main(argv) {
  // run / hook 的脚本参数可能自带 --json / --root 等旗标，必须在通用 parseArgs 之前分派，
  // 只解析入口选项，其余原样透传；命令词前置或旗标前置（--lang en hook ...）均可命中。
  const rt = findRuntimeDispatch(argv);
  if (rt) {
    const { runtimeCommand } = await import('../commands/runtime.mjs');
    return runtimeCommand(rt.kind, argv.slice(0, rt.index).concat(argv.slice(rt.index + 1)));
  }
  const args = parseArgs(argv);
  let command = args._[0] || 'help';
  const lang = normalizeLang(args.lang);
  const t = makeT(lang);

  // 无位置参数且无任何选项（含 --agent/--target 等值形参数，它们不进 flags.size）、交互终端 → 进入 TUI 向导（懒加载，避免影响脚本路径）
  const wizardPath = !args._.length && args.flags.size === 0 && args.lang == null && args.agents.length === 0 && args.target == null
    && process.stdin.isTTY && process.stdout.isTTY;

  // --version / help 类请求（--help / -h / help）不读宿主注册表（help 是静态目录文案），
  // 先于外部宿主加载短路，避免项目层坏 manifest 挡住版本与帮助输出；演进命令（timeline 等）与 MCP 自行处理专属帮助
  if (flag(args, 'version') || flag(args, 'v')) {
    // --json 与 --version 组合：stdout 只允许最终单对象（--json 契约），纯 --version 逐字节不变。
    if (flag(args, 'json')) console.log(JSON.stringify({ version: readVersion() }));
    else console.log(readVersion());
    return 0;
  }
  const SELF_HELP_COMMANDS = new Set(['timeline', 'shadow-run', 'eval', 'evolve', 'optimize-skill', 'runtime', 'mcp', 'wiki', 'workflow', 'pipeline', 'govern', 'delivery']);
  if (command === 'help' && args._[1] && SELF_HELP_COMMANDS.has(args._[1])) {
    command = args._[1];
    args._ = [command, 'help', ...args._.slice(2)];
  } else if (!wizardPath && !SELF_HELP_COMMANDS.has(command) && (flag(args, 'help') || flag(args, 'h') || command === 'help' || command === '-h')) {
    const helpText = t('help', { version: readVersion(), stacks: STACKS.join('|') });
    // --json 与 --help 组合：帮助文案作为单对象的 help 字段输出，纯 --help 逐字节不变。
    if (flag(args, 'json')) console.log(JSON.stringify({ help: helpText }));
    else console.log(helpText);
    return 0;
  }

  // 未知旗标：保留可观测性但不硬拒。旗标面是开放集（各子命令经 args.<key> 直接取值），
  // 硬拒会把合法子命令旗标当成拼写错误打死；这里只向 stderr 提示，stdout 契约不受影响。
  if (args.unknown?.length) {
    console.error(`warning: unknown flag(s): ${args.unknown.map((k) => `--${k}`).join(', ')} (use --help to list options)`);
  }

  // 外部宿主定义必须先于命令分派加载：install / doctor / list-hosts 等都从注册表读取能力面。
  loadExternalHosts({
    target: path.resolve(args.target || process.cwd()),
    files: args.hostManifests || [],
    t,
  });

  if (wizardPath) {
    const { wizardCommand } = await import('../tui/wizard.mjs');
    return wizardCommand({ t, lang });
  }

  // new-host 的输出形态在此层内联（result 对象而非退出码），与原 switch 分支一致。
  if (command === 'new-host') {
    const { newHostCommand } = await loadModule('new-host');
    const result = newHostCommand({ args, t });
    if (flag(args, 'json')) console.log(JSON.stringify(result, null, 2));
    else {
      console.log(result.summary);
      console.log(result.next);
    }
    return 0;
  }
  // evolution 四命令把原始 argv 透传给各自的子命令解析器。
  if (['timeline', 'shadow-run', 'eval', 'evolve', 'optimize-skill'].includes(command)) {
    const mod = await loadModule('evolution');
    const handler = mod[COMMAND_TABLE[command][1]];
    return handler({ args, rawArgv: argv.slice((args.commandIndex ?? 0) + 1), t, lang });
  }

  const entry = COMMAND_TABLE[command];
  if (!entry) {
    const err = new Error(`unknown command: ${command} (available: ${COMMANDS.join(', ')})`);
    err.code = 'BAD_COMMAND';
    throw err;
  }
  const handler = await loadHandler(command);
  const [, , withLang] = COMMAND_TABLE[command];
  return withLang ? handler({ args, t, lang }) : handler({ args, t });
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

export { main, normalizeLang, SUPPORTED_LANGS, flag, COMMANDS };
