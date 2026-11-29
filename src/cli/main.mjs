import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, flag } from './args.mjs';
import { makeT, LANGUAGES } from '../i18n.mjs';
import { loadExternalHosts } from '../hosts/external.mjs';
import { installCommand, STACKS } from '../commands/install.mjs';
import { doctorCommand } from '../commands/doctor.mjs';
import { addHostCommand } from '../commands/add-host.mjs';
import { upgradeCommand } from '../commands/upgrade.mjs';
import { adoptCommand } from '../commands/adopt.mjs';
import { diffCommand, statusCommand } from '../commands/diff.mjs';
import { pruneCommand } from '../commands/prune.mjs';
import { removeHostCommand, uninstallCommand } from '../commands/remove-host.mjs';
import { explainCommand } from '../commands/explain.mjs';
import { listHostsCommand } from '../commands/list-hosts.mjs';
import { workspaceCommand } from '../commands/workspace.mjs';
import { devcontainerCommand } from '../commands/devcontainer.mjs';
import { addSkillCommand, removeSkillCommand, skillsCommand } from '../commands/skills.mjs';
import { newHostCommand } from '../commands/new-host.mjs';
import { policyCommand } from '../commands/policy.mjs';
import { bundleCommand } from '../commands/bundle.mjs';
import { sbomCommand } from '../commands/sbom.mjs';
import { keygenCommand, signCommand, verifySigCommand } from '../commands/notary.mjs';
import { handoffCommand } from '../commands/handoff.mjs';
import { mcpCommand } from '../commands/mcp.mjs';
import { metricsCommand } from '../commands/metrics.mjs';
import { archCommand } from '../commands/arch.mjs';
import { sandboxCommand } from '../commands/sandbox.mjs';
import { gateCommand, ciCommand } from '../commands/gate.mjs';
import { hudCommand } from '../commands/hud.mjs';
import { wikiCommand } from '../commands/wiki.mjs';
import { workflowCommand } from '../commands/workflow.mjs';
import { KIT_ROOT } from '../install/plan.mjs';

const SUPPORTED_LANGS = new Set(LANGUAGES);

// 顶层命令全集（run/hook 在 parseArgs 前分派，help 在短路块处理），unknown command 时提示候选。
const COMMANDS = [
  'install', 'add-host', 'upgrade', 'adopt', 'prune', 'remove-host', 'uninstall',
  'doctor', 'diff', 'status', 'workspace', 'devcontainer', 'add-skill', 'remove-skill',
  'skills', 'new-host', 'explain', 'list-hosts', 'policy', 'bundle', 'sbom',
  'keygen', 'sign', 'verify-sig', 'handoff', 'mcp', 'metrics', 'arch', 'sandbox',
  'gate', 'ci', 'hud', 'rules', 'timeline', 'shadow-run', 'eval', 'optimize-skill', 'wiki', 'workflow', 'pipeline', 'run', 'hook', 'help',
];

function normalizeLang(input) {
  const lang = String(input || 'zh-CN');
  if (!SUPPORTED_LANGS.has(lang)) {
    const err = new Error(`unsupported language: ${lang}`);
    err.code = 'BAD_LANG';
    throw err;
  }
  return lang;
}

async function main(argv) {
  // run / hook 的脚本参数可能自带 --json / --root 等旗标，必须在通用 parseArgs 之前分派，
  // 只解析入口选项，其余原样透传。
  if (argv[0] === 'run' || argv[0] === 'hook') {
    const { runtimeCommand } = await import('../commands/runtime.mjs');
    return runtimeCommand(argv[0], argv.slice(1));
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
    console.log(readVersion());
    return 0;
  }
  const SELF_HELP_COMMANDS = new Set(['timeline', 'shadow-run', 'eval', 'optimize-skill', 'mcp', 'wiki', 'workflow', 'pipeline']);
  if (command === 'help' && args._[1] && SELF_HELP_COMMANDS.has(args._[1])) {
    command = args._[1];
    args._ = [command, 'help', ...args._.slice(2)];
  } else if (!wizardPath && !SELF_HELP_COMMANDS.has(command) && (flag(args, 'help') || flag(args, 'h') || command === 'help' || command === '-h')) {
    console.log(t('help', { version: readVersion(), stacks: STACKS.join('|') }));
    return 0;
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

  switch (command) {
    case 'install':
      return installCommand({ args, t, lang });
    case 'add-host':
      return addHostCommand({ args, t, lang });
    case 'upgrade':
      return upgradeCommand({ args, t, lang });
    case 'adopt':
      return adoptCommand({ args, t });
    case 'prune':
      return pruneCommand({ args, t });
    case 'remove-host':
      return removeHostCommand({ args, t });
    case 'uninstall':
      return uninstallCommand({ args, t });
    case 'doctor':
      return doctorCommand({ args, t, lang });
    case 'diff':
      return diffCommand({ args, t });
    case 'status':
      return statusCommand({ args, t });
    case 'workspace':
      return workspaceCommand({ args, t });
    case 'devcontainer':
      return devcontainerCommand({ args, t });
    case 'add-skill':
      return addSkillCommand({ args, t, lang });
    case 'remove-skill':
      return removeSkillCommand({ args, t });
    case 'skills':
      return skillsCommand({ args, t, lang });
    case 'new-host': {
      const result = newHostCommand({ args, t });
      if (flag(args, 'json')) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(result.summary);
        console.log(result.next);
      }
      return 0;
    }
    case 'explain':
      return explainCommand({ args, t });
    case 'list-hosts':
      return listHostsCommand({ args, t, lang });
    case 'policy':
      return policyCommand({ args, t });
    case 'bundle':
      return bundleCommand({ args, t });
    case 'sbom':
      return sbomCommand({ args, t });
    case 'keygen':
      return keygenCommand({ args, t });
    case 'sign':
      return signCommand({ args, t });
    case 'verify-sig':
      return verifySigCommand({ args, t });
    case 'handoff':
      return handoffCommand({ args, t });
    case 'mcp':
      return mcpCommand({ args, t, lang });
    case 'metrics':
      return metricsCommand({ args, t });
    case 'arch':
      return archCommand({ args, t });
    case 'sandbox':
      return sandboxCommand({ args, t });
    case 'gate':
      return gateCommand({ args, t, lang });
    case 'ci':
      return ciCommand({ args, t, lang });
    case 'hud':
      return hudCommand({ args, t, lang });
    case 'rules': {
      const { rulesCommand } = await import('../commands/rules.mjs');
      return rulesCommand({ args, t, lang });
    }
    case 'timeline': {
      const { timelineCommand } = await import('../commands/evolution.mjs');
      return timelineCommand({ args, rawArgv: argv.slice((args.commandIndex ?? 0) + 1), t, lang });
    }
    case 'shadow-run': {
      const { shadowRunCommand } = await import('../commands/evolution.mjs');
      return shadowRunCommand({ args, rawArgv: argv.slice((args.commandIndex ?? 0) + 1), t, lang });
    }
    case 'eval': {
      const { evalCommand } = await import('../commands/evolution.mjs');
      return evalCommand({ args, rawArgv: argv.slice((args.commandIndex ?? 0) + 1), t, lang });
    }
    case 'optimize-skill': {
      const { optimizeSkillCommand } = await import('../commands/evolution.mjs');
      return optimizeSkillCommand({ args, rawArgv: argv.slice((args.commandIndex ?? 0) + 1), t, lang });
    }
    case 'wiki':
      return wikiCommand({ args, t, lang });
    case 'workflow':
    case 'pipeline':
      return workflowCommand({ args, t, lang });
    default:
      {
        const err = new Error(`unknown command: ${command} (available: ${COMMANDS.join(', ')})`);
        err.code = 'BAD_COMMAND';
        throw err;
      }
  }
}

function readVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(KIT_ROOT, 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

export { main, normalizeLang, SUPPORTED_LANGS, flag, COMMANDS };
