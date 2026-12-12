import { spawnSync } from 'node:child_process';
import { flag } from '../cli/args.mjs';
import { resolveRuntimeRoot, resolveRuntimeScript } from './runtime-helpers.mjs';
import { KIT_ROOT, RUNTIME_ROOT } from '../install/runtime-paths.mjs';
import {
  listEvolutionProposals,
  getEvolutionProposal,
  reviewEvolutionProposal,
} from '../workflow/prescription-flywheel.mjs';

// 包装层帮助里的旗标，和脚本自己的位置子命令不是同一套。
// 这里把帮助承诺的旗标译成脚本 argv。脚本已经认识的位置子命令原样通过。
function pullFlag(args, name, { valued = false } = {}) {
  const out = [];
  let found = false;
  let value;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== name) {
      out.push(args[i]);
      continue;
    }
    found = true;
    if (!valued) continue;
    const next = args[i + 1];
    if (next == null || next.startsWith('--')) return { error: `${name} 缺少数值` };
    value = next;
    i += 1;
  }
  return { args: out, found, value };
}

function passthrough(argv) {
  return argv.length > 0 && !argv[0].startsWith('--');
}

export function translateTimelineArgs(argv) {
  if (passthrough(argv)) return { argv };
  let rest = argv;
  const run = pullFlag(rest, '--run', { valued: true });
  if (run.error) return run;
  rest = run.args;
  const stage = pullFlag(rest, '--stage', { valued: true });
  if (stage.error) return stage;
  rest = stage.args;
  const list = pullFlag(rest, '--list');
  if (list.error) return list;
  rest = list.args;
  const html = pullFlag(rest, '--export-html');
  if (html.error) return html;
  rest = html.args;
  const step = pullFlag(rest, '--step', { valued: true });
  if (step.error) return step;
  rest = step.args;
  const replay = pullFlag(rest, '--replay');
  if (replay.error) return replay;
  rest = replay.args;

  const isReplay = replay.found || step.found;
  if (!list.found && !html.found && !run.found && !isReplay && rest.length === 0) return { help: true };
  if (list.found && html.found) return { error: '--list 与 --export-html 只能选一个' };
  if (isReplay) {
    if (list.found || html.found) return { error: `${step.found ? '--step' : '--replay'} 不能与 --list 或 --export-html 同时使用` };
    if (!run.found) return { error: `${step.found ? '--step' : '--replay'} 须与 --run 一起使用` };
    if (rest.length) return { error: `未知参数: ${rest.join(' ')}` };
    const out = ['replay', '--run', run.value];
    if (step.found) out.push('--step', step.value);
    if (stage.found) out.push('--stage', stage.value);
    return { argv: out };
  }
  if (rest.length) return { error: `未知参数: ${rest.join(' ')}` };
  const out = [html.found ? 'export' : 'query'];
  if (run.found) out.push('--run', run.value);
  if (stage.found) out.push('--stage', stage.value);
  return { argv: out };
}

export function translateShadowArgs(argv) {
  if (passthrough(argv)) return { argv };
  let rest = argv;
  const task = pullFlag(rest, '--task', { valued: true });
  if (task.error) return task;
  rest = task.args;
  const steps = pullFlag(rest, '--max-steps', { valued: true });
  if (steps.error) return steps;
  rest = steps.args;
  const timeout = pullFlag(rest, '--timeout', { valued: true });
  if (timeout.error) return timeout;
  rest = timeout.args;
  const clean = pullFlag(rest, '--clean');
  if (clean.error) return clean;
  rest = clean.args;
  const keep = pullFlag(rest, '--keep');
  if (keep.error) return keep;
  rest = keep.args;
  if (!task.found && !steps.found && !timeout.found && !clean.found && !keep.found && rest.length === 0) return { help: true };
  if (clean.found && keep.found) return { error: '--clean 与 --keep 不能同时使用' };
  if (rest.length) return { error: `未知参数: ${rest.join(' ')}` };
  const out = ['shadow'];
  if (task.found) out.push('--task', task.value);
  if (steps.found) out.push('--max-steps', steps.value);
  if (timeout.found) out.push('--timeout-ms', timeout.value);
  if (keep.found) out.push('--keep');
  return { argv: out };
}

export function translateEvalArgs(argv) {
  if (passthrough(argv)) return { argv };
  let rest = argv;
  const benchmark = pullFlag(rest, '--benchmark');
  if (benchmark.error) return benchmark;
  rest = benchmark.args;
  const rubric = pullFlag(rest, '--rubric');
  if (rubric.error) return rubric;
  rest = rubric.args;
  const threshold = pullFlag(rest, '--threshold', { valued: true });
  if (threshold.error) return threshold;
  rest = threshold.args;
  const fixture = pullFlag(rest, '--fixture', { valued: true });
  if (fixture.error) return fixture;
  rest = fixture.args;
  const model = pullFlag(rest, '--model', { valued: true });
  if (model.error) return model;
  rest = model.args;
  const runner = pullFlag(rest, '--runner', { valued: true });
  if (runner.error) return runner;
  rest = runner.args;
  const runs = pullFlag(rest, '--runs', { valued: true });
  if (runs.error) return runs;
  rest = runs.args;
  const holdout = pullFlag(rest, '--holdout', { valued: true });
  if (holdout.error) return holdout;
  rest = holdout.args;
  const holdoutPassRate = pullFlag(rest, '--holdout-pass-rate', { valued: true });
  if (holdoutPassRate.error) return holdoutPassRate;
  rest = holdoutPassRate.args;
  const cost = pullFlag(rest, '--cost', { valued: true });
  if (cost.error) return cost;
  rest = cost.args;
  const latency = pullFlag(rest, '--latency', { valued: true });
  if (latency.error) return latency;
  rest = latency.args;
  const report = pullFlag(rest, '--report', { valued: true });
  if (report.error) return report;
  rest = report.args;
  const record = pullFlag(rest, '--record');
  if (record.error) return record;
  rest = record.args;
  const any = benchmark.found || rubric.found || threshold.found || fixture.found || model.found || runner.found
    || runs.found || holdout.found || holdoutPassRate.found || cost.found || latency.found
    || report.found || record.found;
  if (!any && rest.length === 0) return { help: true };
  if (rest.length) return { error: `未知参数: ${rest.join(' ')}` };
  const out = ['run'];
  if (rubric.found) out.push('--rubric');
  if (threshold.found) out.push('--threshold', threshold.value);
  if (fixture.found) out.push('--fixture', fixture.value);
  if (model.found) out.push('--model', model.value);
  if (runner.found) out.push('--runner', runner.value);
  if (runs.found) out.push('--runs', runs.value);
  if (holdout.found) out.push('--holdout', holdout.value);
  if (holdoutPassRate.found) out.push('--holdout-pass-rate', holdoutPassRate.value);
  if (cost.found) out.push('--cost', cost.value);
  if (latency.found) out.push('--latency', latency.value);
  if (report.found) out.push('--report', report.value);
  if (record.found) out.push('--record');
  return { argv: out };
}

export function translateOptimizeArgs(argv) {
  if (passthrough(argv)) return { argv };
  let rest = argv;
  const extract = pullFlag(rest, '--extract');
  if (extract.error) return extract;
  rest = extract.args;
  const arbitrate = pullFlag(rest, '--arbitrate');
  if (arbitrate.error) return arbitrate;
  rest = arbitrate.args;
  const apply = pullFlag(rest, '--apply');
  if (apply.error) return apply;
  rest = apply.args;
  const rollback = pullFlag(rest, '--rollback');
  if (rollback.error) return rollback;
  rest = rollback.args;
  const skill = pullFlag(rest, '--skill', { valued: true });
  if (skill.error) return skill;
  rest = skill.args;
  const dry = pullFlag(rest, '--dry-run');
  if (dry.error) return dry;
  rest = dry.args;
  const delta = pullFlag(rest, '--min-delta', { valued: true });
  if (delta.error) return delta;
  rest = delta.args;
  if (extract.found && (arbitrate.found || apply.found || rollback.found)) return { error: '--extract 不能与 --arbitrate / --apply / --rollback 同时使用' };
  const any = extract.found || arbitrate.found || apply.found || rollback.found || skill.found || dry.found || delta.found;
  if (!any && rest.length === 0) return { help: true };
  if (!extract.found && !arbitrate.found && !apply.found && !rollback.found) return { error: '需要 --extract、--arbitrate、--apply 或 --rollback' };
  if (rest.length) return { error: `未知参数: ${rest.join(' ')}` };
  const out = [extract.found ? 'extract' : rollback.found ? 'rollback' : 'optimize'];
  if (skill.found) out.push('--skill', skill.value);
  if (arbitrate.found) out.push('--arbitrate');
  if (apply.found) out.push('--apply');
  if (dry.found) out.push('--dry-run');
  if (delta.found) out.push('--min-delta', delta.value);
  return { argv: out };
}

// args.mjs 的全局契约同时认 --key value 与 --key=value；包装层只剔除空格形式，
// 等号形式会漏进翻译层被当成未知参数。这里两种拼写一并消费，空值（--key=）留给翻译层拒。
function stripConsumed(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    if (name === '--root' || name === '--target' || name === '--lang') {
      if (eq === -1) i += 1;
      else if (eq === token.length - 1) out.push(token);
      continue;
    }
    out.push(token);
  }
  return out;
}

function runRuntimeScript(scriptName, { args, scriptArgs, capture = false }) {
  const root = resolveRuntimeRoot({ root: args.root || args.target });
  const scriptFile = resolveRuntimeScript(scriptName);
  const forwarded = [...scriptArgs];
  if (flag(args, 'json') && !forwarded.includes('--json')) forwarded.push('--json');

  const env = {
    ...process.env,
    FLOW_KIT_PROJECT_ROOT: root,
    FLOW_KIT_RUNTIME_ROOT: RUNTIME_ROOT,
    FLOW_KIT_CLI_ROOT: KIT_ROOT,
  };

  return spawnSync(process.execPath, [scriptFile, ...forwarded], {
    cwd: root,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: capture ? 'utf8' : undefined,
    env,
  });
}

function forwardToScript(scriptName, { args, helpText, translate, rawArgv = process.argv.slice(3) }) {
  if (args._[1] === 'help' || flag(args, 'help') || flag(args, 'h')) {
    console.log(helpText.trim());
    return 0;
  }

  // 从 args 中剔除第一位子命令名（自身名字）。--root / --target 已用于定位仓库，不传给脚本。
  // rawArgv 由入口按 commandIndex 切片传入；直接调用时回落到 process.argv.slice(3)。
  const cleanedArgv = stripConsumed(rawArgv.filter((a) => a !== '--json' && a !== '--strict'));
  let filtered = cleanedArgv;
  if (translate) {
    const translated = translate(cleanedArgv);
    if (translated.error) {
      console.error(translated.error);
      console.log(helpText.trim());
      return 2;
    }
    if (translated.help) {
      console.log(helpText.trim());
      return 0;
    }
    filtered = translated.argv;
  }
  if (flag(args, 'json')) filtered.push('--json');

  const run = runRuntimeScript(scriptName, { args, scriptArgs: filtered });
  return run.status ?? 1;
}

export function evolveCommand({ args, rawArgv = process.argv.slice(3), t, lang }) {
  const isEn = lang === 'en';
  const helpText = isEn ? `
Usage: flow-kit evolve [--days <n>] [--out <path>] [--propose] [--json]

Options:
  --days <n>     Audit window in days (default 30)
  --out <path>   Report path (default workflow/evolution/<date>.md)
  --propose      Also write <date>-proposals.md
  --json         Output a machine-readable summary
` : `
用法：flow-kit evolve [--days <n>] [--out <path>] [--propose] [--json]

参数：
  --days <n>     审计窗口天数（默认 30）
  --out <path>   报告路径（默认 workflow/evolution/<date>.md）
  --propose      另写 <date>-proposals.md
  --json         输出机器可读摘要
`;
  return forwardToScript('evolve', { args, helpText, rawArgv });
}

export function timelineCommand({ args, rawArgv = process.argv.slice(3), t, lang }) {
  const isEn = lang === 'en';
  const helpText = isEn ? `
Usage: flow-kit timeline [--run <id>] [--list] [--stage <name>] [--step <idx>] [--json]
       flow-kit timeline export --run <id> [--stage <name>] [--json]
       flow-kit timeline replay --run <id> [--step <idx>] [--json]

Options:
  --run <id>          Pipeline run ID
  --list              Query canonical timeline event stream (requires --run)
  --step <idx>        Step index for replay (requires --run)
  --json              Output in JSON format

Subcommands:
  export              flow-kit timeline export --run <id> exports self-contained offline HTML review bundle
  replay              flow-kit timeline replay --run <id> [--step <idx>] replays state snapshot
` : `
用法：flow-kit timeline [--run <id>] [--list] [--stage <name>] [--step <idx>] [--json]
      flow-kit timeline export --run <id> [--stage <name>] [--json]
      flow-kit timeline replay --run <id> [--step <idx>] [--json]

参数：
  --run <id>          指定流水线运行 ID
  --list              查询规范时序事件流（须与 --run 同用；缺 --run 会退出并提示）
  --step <idx>        指定回溯步骤（replay，须与 --run 同用）
  --json              输出 JSON 格式

export 子命令：flow-kit timeline export --run <id> 导出自包含离线单页 HTML 复盘包（文件按 runId 命名）
replay 子命令：flow-kit timeline replay --run <id> [--step <idx>] 重放指定运行在某步骤的状态快照
`;
  return forwardToScript('timeline-trace', { args, helpText, translate: translateTimelineArgs, rawArgv });
}

export function shadowRunCommand({ args, rawArgv = process.argv.slice(3), t, lang }) {
  const isEn = lang === 'en';
  const helpText = isEn ? `
Usage: flow-kit shadow-run [--task <desc>] [--max-steps <n>] [--timeout <ms>] [--clean] [--status] [--keep] [--json]

Options:
  --task <desc>       Target task for shadow sandbox execution
  --max-steps <n>     Hard step budget ceiling (default 50)
  --timeout <ms>      Maximum wall-clock timeout fuse (milliseconds)
  --clean             Clean/reset shadow sandbox directories
  --status            Inspect lingering or active shadow sandboxes
  --keep              Keep shadow sandbox workspace (auto-cleaned by default)
  --json              Output in JSON format
` : `
用法：flow-kit shadow-run [--task <desc>] [--max-steps <n>] [--timeout <ms>] [--clean] [--status] [--keep] [--json]

参数：
  --task <desc>       指定影子沙箱执行的目标任务
  --max-steps <n>     硬性步数预算上限（默认 50）
  --timeout <ms>      最大墙钟耗时熔断（毫秒）
  --clean             清理/重置影子沙箱目录
  --status            查询残留或活跃影子沙箱状态
  --keep              保留影子工作区（默认自动清理）
  --json              输出 JSON 格式
`;
  if (args._[1] === 'help' || flag(args, 'help') || flag(args, 'h')) {
    console.log(helpText.trim());
    return 0;
  }
  if (flag(args, 'clean') && !args.task && args['max-steps'] == null && args.timeout == null && args._[1] !== 'shadow') {
    const res = runRuntimeScript('headless-driver', { args, scriptArgs: ['clean'], capture: true });
    let cleaned = 0;
    let skipped = 0;
    try {
      const parsed = JSON.parse(res.stdout || '{}');
      cleaned = parsed.cleaned || 0;
      skipped = parsed.skipped || 0;
    } catch { /* fallback 0 */ }
    if (flag(args, 'json')) console.log(JSON.stringify({ ok: true, cleaned, skipped }, null, 2));
    else console.log(t('shadowRun.cleaned', { count: cleaned }));
    return res.status ?? 0;
  }
  if (flag(args, 'status') && !args.task && args['max-steps'] == null && args.timeout == null && args._[1] !== 'shadow' && args._[1] !== 'status') {
    const res = runRuntimeScript('headless-driver', { args, scriptArgs: ['status'], capture: true });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    return res.status ?? 0;
  }
  return forwardToScript('headless-driver', { args, helpText, translate: translateShadowArgs, rawArgv });
}

export function evalCommand({ args, rawArgv = process.argv.slice(3), t, lang }) {
  const isEn = lang === 'en';
  const helpText = isEn ? `
Usage: flow-kit eval [--benchmark] [--rubric] [--threshold <0..1>] [--model <name>] [--fixture <id>] [--runner <cmd>] [--runs <n>] [--holdout <path>] [--holdout-pass-rate <0..1>] [--cost <usd>] [--latency <ms>] [--report <path>] [--record] [--json]

Options:
  --benchmark         Execute standard engineering benchmark suite
  --rubric            Compute 5-dimension scorecard and render radar chart
  --threshold <n>     Pass threshold (default 0.8)
  --model <name>      Target agent model identifier
  --fixture <id>      Specify individual benchmark task fixture
  --runner <cmd>      Tokenized runner command executed in each fixture workspace (shell metacharacters rejected)
  --runs <n>          Repeat the suite n times and aggregate mean/variance (1..50)
  --holdout <path>    Holdout task pack outside the install tree
  --holdout-pass-rate <0..1>  Holdout subset pass rate (required with --holdout)
  --cost <usd>        Total evaluation cost in USD
  --latency <ms>      Total evaluation wall-clock latency in ms
  --report <path>     Export Markdown evaluation review report
  --record            Register passing benchmark credential to agent-eval gate
  --json              Output in JSON format
` : `
用法：flow-kit eval [--benchmark] [--rubric] [--threshold <0..1>] [--model <name>] [--fixture <id>] [--runner <cmd>] [--runs <n>] [--holdout <path>] [--holdout-pass-rate <0..1>] [--cost <usd>] [--latency <ms>] [--report <path>] [--record] [--json]

参数：
  --benchmark         执行标准研发任务基准套件
  --rubric            计算 5 维效能评分卡并生成雷达图
  --threshold <n>     准入分数阈值（默认 0.8）
  --model <name>      指定被测智能体模型标识
  --fixture <id>      指定单项基准评测任务
  --runner <cmd>      在 fixture 工作区执行的外部命令（按引号切分，拒绝 shell 元字符；用于包装 agent CLI）
  --runs <n>          重复跑 n 轮并聚合均值/方差（1..50）
  --holdout <path>    holdout 任务集路径（放在安装树之外）
  --holdout-pass-rate <0..1>  holdout 子集通过率（与 --holdout 同用）
  --cost <usd>        本次评测总费用（USD）
  --latency <ms>      本次评测总墙钟（毫秒）
  --report <path>     导出 Markdown 格式评测复盘报告
  --record            将评测通过凭证自动登记至 agent-eval 门禁
  --json              输出 JSON 格式
`;
  return forwardToScript('agent-evaluator', { args, helpText, translate: translateEvalArgs, rawArgv });
}

export function optimizeSkillCommand({ args, rawArgv = process.argv.slice(3), t, lang }) {
  const isEn = lang === 'en';
  const helpText = isEn ? `
Usage: flow-kit optimize-skill [--skill <name>] [--extract] [--arbitrate] [--apply] [--rollback] [--min-delta <0..1>] [--json]
       flow-kit optimize-skill --list-proposals [--json]
       flow-kit optimize-skill --show-proposal <id> [--json]
       flow-kit optimize-skill --approve-proposal <id> [--skill <name>] [--dry-run] [--approver <name>] [--comment <text>] [--json]
       flow-kit optimize-skill --reject-proposal <id> [--approver <name>] [--comment <text>] [--json]

Options:
  --skill <name>           Target skill name
  --extract                Extract defect patterns and suggestions from historical prescriptions
  --arbitrate              Run A/B two-arm adversarial arbitration in shadow sandbox
  --apply                  Safely apply winning version with zero regressions
  --rollback               One-click rollback of latest skill optimization
  --min-delta <n>          Minimum pass rate gain required to win (default 0.10)
  --list-proposals         List evolution proposals generated from high-confidence prescriptions
  --show-proposal <id>     Inspect a specific evolution proposal
  --approve-proposal <id>  Approve an evolution proposal (writes anchor block if --skill is passed)
  --reject-proposal <id>   Reject an evolution proposal and freeze overwrite
  --json                   Output in JSON format
` : `
用法：flow-kit optimize-skill [--skill <name>] [--extract] [--arbitrate] [--apply] [--rollback] [--min-delta <0..1>] [--json]
      flow-kit optimize-skill --list-proposals [--json]
      flow-kit optimize-skill --show-proposal <id> [--json]
      flow-kit optimize-skill --approve-proposal <id> [--skill <name>] [--dry-run] [--approver <name>] [--comment <text>] [--json]
      flow-kit optimize-skill --reject-proposal <id> [--approver <name>] [--comment <text>] [--json]

参数：
  --skill <name>           目标技能名称
  --extract                从历史处方提取缺陷模式与优化建议
  --arbitrate              在影子沙箱执行 A/B 双臂对抗裁决
  --apply                  零回归安全应用胜出版本
  --rollback               一键回滚最近一次技能优化
  --min-delta <n>          胜出所需的最小通过率提升门槛（默认 0.10）
  --list-proposals         列出高置信度处方沉淀的演化提案
  --show-proposal <id>     查看指定演化提案详情
  --approve-proposal <id>  批准演化提案（配合 --skill 时幂等写入 SKILL.md 锚点段）
  --reject-proposal <id>   驳回演化提案并保留人工决策
  --json                   输出 JSON 格式
`;

  if (args._[1] === 'help' || flag(args, 'help') || flag(args, 'h')) {
    console.log(helpText.trim());
    return 0;
  }

  const isListProposals = flag(args, 'list-proposals');
  const showId = args['show-proposal'];
  const approveId = args['approve-proposal'];
  const rejectId = args['reject-proposal'];

  if (isListProposals || showId || approveId || rejectId) {
    const root = resolveRuntimeRoot({ root: args.root || args.target });
    const asJson = flag(args, 'json');

    if (isListProposals) {
      const proposals = listEvolutionProposals(root);
      if (asJson) {
        console.log(JSON.stringify({ ok: true, count: proposals.length, proposals }, null, 2));
      } else if (proposals.length === 0) {
        console.log(isEn ? 'No evolution proposals found.' : '当前项目暂无待审阅的演化提案。');
      } else {
        for (const p of proposals) {
          console.log(`[${p.status}] ${p.prescriptionId} (${p.category}) -> ${p.proposedGuidance}`);
        }
      }
      return 0;
    }

    if (showId) {
      const proposal = getEvolutionProposal(root, String(showId));
      if (!proposal) {
        const err = new Error(`Evolution proposal '${showId}' not found`);
        err.code = 'PROPOSAL_NOT_FOUND';
        throw err;
      }
      if (asJson) {
        console.log(JSON.stringify({ ok: true, proposal }, null, 2));
      } else {
        const confidence = proposal.confidence ?? proposal.decayedConfidence;
        const occurrences = proposal.occurrences ?? proposal.successCount;
        console.log([
          `id: ${proposal.prescriptionId || proposal.id || '-'}`,
          `status: ${proposal.status || '-'}`,
          `title: ${proposal.title || proposal.rootCause || proposal.category || '-'}`,
          `targetSkill: ${proposal.targetSkill || proposal.module || '-'}`,
          `confidence: ${confidence ?? '-'}`,
          `occurrences: ${occurrences ?? '-'}`,
          `recommendedCommand: ${proposal.recommendedCommand || '-'}`,
        ].join('\n'));
      }
      return 0;
    }

    const decision = approveId ? 'approve' : 'reject';
    const targetId = String(approveId || rejectId);
    const result = reviewEvolutionProposal(root, targetId, {
      decision,
      reviewer: args.approver ? String(args.approver) : 'user',
      comment: args.comment ? String(args.comment) : null,
      skill: args.skill ? String(args.skill) : null,
      dryRun: flag(args, 'dry-run'),
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        isEn
          ? `Proposal '${result.proposalId}' ${result.dryRun ? '(dry-run) ' : ''}${result.decision}ed -> status=${result.status}${result.skillFile ? ` (${result.skillFile})` : ''}`
          : `演化提案 '${result.proposalId}' ${result.dryRun ? '(预演) ' : ''}已${result.decision === 'approve' ? '批准' : '驳回'} -> status=${result.status}${result.skillFile ? ` (${result.skillFile})` : ''}`,
      );
    }
    return 0;
  }

  return forwardToScript('skill-optimizer', { args, helpText, translate: translateOptimizeArgs, rawArgv });
}
