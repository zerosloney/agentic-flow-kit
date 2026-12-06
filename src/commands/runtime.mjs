// 运行时能力入口（R5-1a）：脚本与 hook 适配器随包分发，项目侧只保留声明式接线。
// 契约：
//   flow-kit run <script> [--root <dir>] [-- <args...>]
//   flow-kit hook <hook>  [--root <dir>] [-- <args...>]
// - 目标根解析顺序：--root > FLOW_KIT_PROJECT_ROOT > 从 cwd 向上找 .agents > cwd。
// - 子进程 cwd 固定为目标根，并注入 FLOW_KIT_PROJECT_ROOT / FLOW_KIT_RUNTIME_*，
//   脚本据此定位项目配置；脚本自身仍可被直接 node 执行（回退到包内相对路径）。
import { makeT, LANGUAGES } from '../i18n.mjs';
import { hookCommand } from './hook.mjs';
import { readKitVersion } from '../install/version.mjs';
import { RUNTIME_SCRIPTS, RUNTIME_HOOKS } from '../install/runtime-paths.mjs';
import {
  resolveRuntimeRoot,
  resolveRuntimeScript,
  resolveRuntimeHook,
  listRuntime,
  runChild,
  parseLang,
} from './runtime-helpers.mjs';

function usageError(message, key) {
  const err = new Error(message);
  err.code = key;
  return err;
}

// 只解析入口自己的选项；--root 允许出现在脚本名之后（等价于入口注入项目根），
// 其余位置参数与旗标原样交给脚本。
export function parseRuntimeArgs(argv) {
  const out = { name: null, root: null, list: false, help: false, rest: [], lang: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      const rest = argv.slice(i + 1);
      if (out.name) out.rest.push(...rest);
      else if (rest.length) {
        out.name = rest[0];
        out.rest.push(...rest.slice(1));
      }
      break;
    }
    if (arg === '--root' && argv[i + 1]) { out.root = argv[++i]; continue; }
    if (arg.startsWith('--root=')) { out.root = arg.slice('--root='.length); continue; }
    if (!out.name) {
      if (arg === '--list') { out.list = true; continue; }
      if (arg === '--help' || arg === '-h') { out.help = true; continue; }
      if (arg === '--lang' && argv[i + 1]) { out.lang = argv[++i]; continue; }
      if (arg.startsWith('--lang=')) { out.lang = arg.slice('--lang='.length); continue; }
      if (arg.startsWith('-')) {
        const err = new Error(`unknown option: ${arg}`);
        err.code = 'MISSING_ARG';
        throw err;
      }
      out.name = arg;
      continue;
    }
    out.rest.push(arg);
  }
  return out;
}

export function runtimeCommand(kind, argv) {
  if (kind === 'hook') {
    return hookCommand(argv);
  }
  const requestedLang = parseLang(argv);
  const lang = LANGUAGES.includes(requestedLang) ? requestedLang : 'zh-CN';
  const t = makeT(lang);
  const opts = parseRuntimeArgs(argv);

  if (opts.help) {
    console.log(t(kind === 'run' ? 'runtime.runUsage' : 'runtime.hookUsage'));
    return 0;
  }

  if (opts.list) {
    const names = listRuntime(kind === 'run' ? RUNTIME_SCRIPTS : RUNTIME_HOOKS, kind === 'run' ? '.mjs' : '.cjs');
    const extra = kind === 'hook' ? listRuntime(RUNTIME_HOOKS, '.mjs') : [];
    for (const name of [...new Set([...names, ...extra])].sort()) console.log(name);
    return 0;
  }

  if (!opts.name) throw usageError(t('runtime.missingName'), 'MISSING_ARG');

  const target = resolveRuntimeRoot({ root: opts.root });
  const file = kind === 'run'
    ? resolveRuntimeScript(opts.name)
    : resolveRuntimeHook(opts.name);
  // 仅 run 路径注入：子脚本（如 check-local-gates）可直接采信本包版本，
  // 省去一次 flow-kit/node 子进程探测；hook 子进程不注入，行为保持不变。
  if (kind === 'run') {
    process.env.FLOW_KIT_CLI_VERSION = readKitVersion();
    process.env.FLOW_KIT_NODE_VERSION = process.version;
  }
  return runChild({ file, target, args: opts.rest });
}
