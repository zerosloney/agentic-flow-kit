// flow-kit workflow / pipeline 子命令的薄路由：参数预处理 → 按子命令分派到 workflow/ 下的处理器。
// 处理器按领域拆分（docs / pipeline / scope / handoff / dag / ticket / heal / worktree / import /
// compile / journal / conformance / bridge / verify-plan / schedule / approvals），统一签名
// `async function xCommand(ctx)`，返回退出码；公共原语在 workflow/shared.mjs，帮助文案在 workflow/help.mjs。
// 对外导出面：scanWorkflowDocs / scanPipelineRuns / loadPipelineRuns / findActivePlan /
// getWorkflowHelp / WORKFLOW_SUBCOMMAND_ALIASES / workflowCommand。
import path from 'node:path';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import {
  scanWorkflowDocs,
  scanPipelineRuns,
  loadPipelineRuns,
  findActivePlan,
} from './workflow/shared.mjs';
import { getWorkflowHelp } from './workflow/help.mjs';
import {
  checkCommand,
  buildCommand,
  statusCommand,
  boardCommand,
  archiveCommand,
  newCommand,
} from './workflow/docs.mjs';
import {
  stepCommand,
  startCommand,
  abortCommand,
  watchdogCommand,
} from './workflow/pipeline.mjs';
import { scopeCommand, testImpactCommand } from './workflow/scope.mjs';
import { handoffCommand } from './workflow/handoff.mjs';
import { dagCommand } from './workflow/dag.mjs';
import { ticketCommand } from './workflow/ticket.mjs';
import { healCommand } from './workflow/heal.mjs';
import { worktreeCommand } from './workflow/worktree.mjs';
import { importCommand } from './workflow/import.mjs';
import { compileCommand } from './workflow/compile.mjs';
import { journalCommand } from './workflow/journal.mjs';
import { conformanceCommand } from './workflow/conformance.mjs';
import { bridgeCommand } from './workflow/bridge.mjs';
import { verifyPlanCommand } from './workflow/verify-plan.mjs';
import { scheduleCommand } from './workflow/schedule.mjs';
import { approvalsCommand } from './workflow/approvals.mjs';
import {
  WORKFLOW_SUBCOMMAND_ALIASES,
  ROUTING_ONLY_ALIASES,
} from './workflow/subcommands.mjs';

export { WORKFLOW_SUBCOMMAND_ALIASES };

export { scanWorkflowDocs, scanPipelineRuns, loadPipelineRuns, findActivePlan, getWorkflowHelp };

// 子命令处理器：canonical 名 → 处理器。
const SUBCOMMAND_HANDLERS = {
  check: checkCommand,
  build: buildCommand,
  status: statusCommand,
  board: boardCommand,
  archive: archiveCommand,
  new: newCommand,
  import: importCommand,
  compile: compileCommand,
  journal: journalCommand,
  conformance: conformanceCommand,
  bridge: bridgeCommand,
  'verify-plan': verifyPlanCommand,
  schedule: scheduleCommand,
  approvals: approvalsCommand,
  step: stepCommand,
  start: startCommand,
  abort: abortCommand,
  watchdog: watchdogCommand,
  scope: scopeCommand,
  'test-impact': testImpactCommand,
  handoff: handoffCommand,
  dag: dagCommand,
  ticket: ticketCommand,
  heal: healCommand,
  worktree: worktreeCommand,
};

const SUBCOMMANDS = { ...SUBCOMMAND_HANDLERS };
for (const [alias, canonical] of Object.entries({ ...WORKFLOW_SUBCOMMAND_ALIASES, ...ROUTING_ONLY_ALIASES })) {
  SUBCOMMANDS[alias] = SUBCOMMAND_HANDLERS[canonical];
}

export async function workflowCommand({ args, t, lang = 'zh-CN' }) {
  const isEn = lang === 'en' || flag(args, 'en') || args.lang === 'en';
  const effectiveLang = isEn ? 'en' : 'zh-CN';
  const hasHelpFlag = flag(args, 'help') || flag(args, 'h') || args._.includes('-h') || args._.includes('--help');
  const rawSub = args._.slice(1).find((a) => !a.startsWith('-')) || null;

  if (args._[1] === 'help' || args._[1] === '-h' || args._[1] === '--help') {
    const targetSub = args._[2] && !args._[2].startsWith('-') ? args._[2] : null;
    console.log(getWorkflowHelp(targetSub, effectiveLang));
    return 0;
  }

  if (hasHelpFlag) {
    console.log(getWorkflowHelp(rawSub, effectiveLang));
    return 0;
  }

  const subcommand = (rawSub || 'check').toLowerCase();
  const subIdx = rawSub ? args._.indexOf(rawSub) : -1;
  const positionalAfterSub = subIdx >= 0 ? args._.slice(subIdx + 1) : [];
  const target = resolveTarget(args);
  const handler = SUBCOMMANDS[subcommand];
  // 未知子命令的判定须在 resolveTarget 之后：--target 无效时保持 TARGET_MISSING(3) 先于 BAD_ARGS(2)。
  if (!handler) {
    const err = new Error(t('error.workflowUsage', { subcommand }));
    err.code = 'BAD_ARGS';
    throw err;
  }

  return handler({
    args,
    t,
    lang,
    isEn,
    effectiveLang,
    subcommand,
    positionalAfterSub,
    target,
    isJson: flag(args, 'json'),
    isStrict: flag(args, 'strict'),
    wfDir: path.join(target, 'workflow'),
    pipelinesDir: path.join(target, '.agents', 'pipelines'),
    pipelineCfg: path.join(target, '.agents', 'config', 'pipeline.json'),
  });
}
