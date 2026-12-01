import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { flag } from '../cli/args.mjs';
import { resolveTarget } from '../install/target.mjs';
import { RUNTIME_SCRIPTS } from '../install/runtime-paths.mjs';
import { scanTaint, generateHandoffId } from '../install/handoff.mjs';
import {
  parseDag, renderAsciiGraph, renderMermaidGraph, DagEngine,
  RUN_STATUS, DAG_RUNS_DIR_REL,
  readDagRun, abortDagRun,
} from '../workflow/dag-engine.mjs';
import { TicketRouter, PERSPECTIVES } from '../workflow/ticket-router.mjs';
import {
  FailureClassifier,
  HealingPlanGenerator,
  readSelfHealingRecords,
} from '../workflow/self-healing.mjs';
import {
  loadPrescriptionStore,
  calculateDecayedConfidence,
  matchPrescriptionsForFailure,
  syncDagRunsToPrescriptions,
} from '../workflow/prescription-flywheel.mjs';
import {
  MERGE_STRATEGY,
  CLEANUP_POLICY,
  readWorktreeRecords,
  listManagedWorktrees,
  pruneManagedWorktrees,
} from '../workflow/worktree-arbiter.mjs';
import {
  listDagPresets,
  scaffoldDagPipeline,
} from '../workflow/dag-presets.mjs';
import { AGENT_CONTRACTS_REL } from '../governance/agent-gateway.mjs';
import {
  evaluateDagRunForCi,
  formatDagCiMarkdown,
} from '../workflow/dag-ci-bridge.mjs';

const DOC_TYPES = ['intents', 'specs', 'plans', 'incidents'];

// graph/渲染英文标签（键名单源 = dag-engine 的 DEFAULT_GRAPH_LABELS 键集）；中文走引擎缺省，不传 labels
const EN_GRAPH_LABELS = {
  concurrency: 'Concurrency',
  topoOrder: 'Topological execution order',
  topoGraph: 'Node dependency graph',
  role: 'role',
  model: 'model',
  action: 'action',
  deps: 'deps',
  triggers: 'triggers',
  root: 'Root node',
  end: 'End',
  verified: 'Topology verified (acyclic, valid directed-acyclic graph structure)',
};

function parseDocHeader(text) {
  const meta = {};
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^(\S+):\s*(.*)$/);
      if (kv) meta[kv[1].trim()] = kv[2].trim();
    }
  }
  const h1 = text.match(/^# (.+)$/m);
  let title = h1 ? h1[1].trim() : '';
  const dash = title.match(/\S+\s*(?:[—–]+|\s-\s)\s*(.+)$/);
  if (dash) title = dash[1].trim();
  return { meta, title };
}

// active：活跃状态集（{ doc, incident }，单源 workflow-enums.txt 经 scripts/workflow-enums.mjs 读取器取数）——
// 本文件不得抄枚举字面量（单源纪律）
export function scanWorkflowDocs(target, active) {
  const wfDir = path.join(target, 'workflow');
  if (!fs.existsSync(wfDir)) return null;

  const activeDocs = [];
  let archivedCount = 0;

  for (const type of DOC_TYPES) {
    const dir = path.join(wfDir, type);
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.md') || entry.name.startsWith('_')) continue;
      const fullPath = path.join(dir, entry.name);
      let content = '';
      try {
        content = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const { meta, title } = parseDocHeader(content);
      const status = meta.status || meta['状态'] || 'unknown';
      const level = meta.level || meta['级别'] || '';
      const name = entry.name.slice(0, -3);

      const activeSet = type === 'incidents' ? active.incident : active.doc;
      if (activeSet.has(status.toLowerCase())) {
        activeDocs.push({
          type,
          name,
          file: `workflow/${type}/${entry.name}`,
          status,
          level,
          title,
        });
      } else {
        archivedCount += 1;
      }
    }
  }

  return {
    activeCount: activeDocs.length,
    archivedCount,
    activeDocs,
  };
}

export function scanPipelineRuns(target) {
  const runsDir = path.join(target, '.agents', 'cache', 'pipeline-runs');
  if (!fs.existsSync(runsDir)) {
    return { activeRun: null, historyCount: 0 };
  }
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return { activeRun: null, historyCount: 0 };
  }
  let activeRun = null;
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (data && data.stopType !== 'done' && data.stopType !== 'aborted') {
        if (!activeRun || (data.updatedAt && data.updatedAt > (activeRun.updatedAt || ''))) {
          activeRun = {
            runId: data.runId || f.replace(/\.json$/, ''),
            stage: data.stage || 'unknown',
            stopType: data.stopType || 'in_flight',
            inFlight: Boolean(data.inFlight),
            requirement: data.requirement ? data.requirement.slice(0, 80) : '',
            updatedAt: data.updatedAt || null,
          };
        }
      }
    } catch {
      // ignore corrupt cache file
    }
  }
  return {
    activeRun,
    historyCount: files.length,
  };
}

export function loadPipelineRuns(target) {
  let runsDir = path.join(target, '.agents', 'cache', 'pipeline-runs');
  if (!fs.existsSync(runsDir)) {
    const fallbackDir = path.join(target, '.agents', 'pipeline-runs');
    if (fs.existsSync(fallbackDir)) runsDir = fallbackDir;
  }
  if (!fs.existsSync(runsDir)) return [];
  let files = [];
  try {
    files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const runs = [];
  for (const f of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
      if (data && typeof data === 'object') {
        runs.push(data);
      }
    } catch {
      // ignore corrupt cache file
    }
  }
  return runs;
}

export function findActivePlan(target) {
  const plansDir = path.join(target, 'workflow', 'plans');
  if (!fs.existsSync(plansDir)) return null;

  let files;
  try {
    files = fs.readdirSync(plansDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const plans = [];
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith('.md') || f.name.startsWith('_')) continue;
    const full = path.join(plansDir, f.name);
    try {
      const stat = fs.statSync(full);
      const content = fs.readFileSync(full, 'utf8');
      const { meta, title } = parseDocHeader(content);
      const status = String(meta.status || meta['状态'] || '').toLowerCase();
      plans.push({
        file: path.join('workflow', 'plans', f.name).replace(/\\/g, '/'),
        status,
        mtime: stat.mtimeMs,
        title,
      });
    } catch {
      continue;
    }
  }

  if (plans.length === 0) return null;

  const activeStatuses = ['implementing', 'in_progress', 'approved', 'review'];
  for (const s of activeStatuses) {
    const matched = plans.filter((p) => p.status === s).sort((a, b) => b.mtime - a.mtime);
    if (matched.length > 0) return matched[0].file;
  }

  plans.sort((a, b) => b.mtime - a.mtime);
  return plans[0].file;
}

export function getWorkflowHelp(subcommand, lang = 'zh-CN') {
  const isEn = lang === 'en';
  const sub = String(subcommand || '').toLowerCase();

  if (sub === 'check' || sub === 'verify' || sub === 'lint') {
    return isEn
      ? `Usage: flow-kit workflow check [--target <dir>] [--strict] [--json]

Verify orchestration specs (.agents/pipelines/*.md), pipeline state machine closure, and workflow/INDEX.md consistency.

Options:
  --target <dir>  Target project root (default: current directory)
  --strict        Strict mode: fail on advisory warnings (W1-W4)
  --json          Output verification results as structured JSON
  -h, --help      Show help for check subcommand`
      : `用法：flow-kit workflow check [--target <dir>] [--strict] [--json]

校验编排脚本规范（.agents/pipelines/*.md）、pipeline 状态机闭包契约与 workflow/INDEX.md 一致性。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --strict        严格模式：存在告警（W1-W4）时判红返回非零
  --json          以结构化 JSON 格式输出校验结果
  -h, --help      显示 check 子命令帮助`;
  }

  if (sub === 'build' || sub === 'gen' || sub === 'index') {
    return isEn
      ? `Usage: flow-kit workflow build [--target <dir>] [--dry-run] [--json]

Regenerate workflow/INDEX.md active layers and task projections (aggregating intents, specs, plans, incidents, and confirmations).

Options:
  --target <dir>  Target project root (default: current directory)
  --dry-run       Preview diff without writing files to disk
  --json          Output build summary as JSON
  -h, --help      Show help for build subcommand`
      : `用法：flow-kit workflow build [--target <dir>] [--dry-run] [--json]

重新生成 workflow/INDEX.md 活跃层索引与任务投影（聚合 intents、specs、plans、incidents 与确认台账）。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --dry-run       仅预览生成摘要与差异，不写盘
  --json          以 JSON 格式输出生成摘要
  -h, --help      显示 build 子命令帮助`;
  }

  if (sub === 'status') {
    return isEn
      ? `Usage: flow-kit workflow status [--target <dir>] [--json]

Display workflow active documents, task projections, and pipeline execution status.

Options:
  --target <dir>  Target project root (default: current directory)
  --json          Output status details as JSON
  -h, --help      Show help for status subcommand`
      : `用法：flow-kit workflow status [--target <dir>] [--json]

查看目标项目中 workflow 活跃文档、任务投影与 pipeline 流水线执行状态。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --json          以 JSON 格式输出状态详情
  -h, --help      显示 status 子命令帮助`;
  }

  if (sub === 'board') {
    return isEn
      ? `Usage: flow-kit workflow board [--target <dir>] [--port <port>] [--no-open] [--json]

Launch or connect to the workflow live visual dashboard (read-only web board).

Options:
  --target <dir>  Target project root (default: current directory)
  --port <port>   Explicit base port (default: 8933 or slot-based)
  --no-open       Do not automatically open browser on fresh start
  --json          Output connection info as JSON
  -h, --help      Show help for board subcommand`
      : `用法：flow-kit workflow board [--target <dir>] [--port <port>] [--no-open] [--json]

启动或接入 workflow 实时可视化看板（本地只读 Web 服务）。

选项：
  --target <dir>  目标项目根目录（缺省为当前目录）
  --port <port>   显式指定基准端口（缺省为 8933 或槽位偏移）
  --no-open       全新启动时不自动打开本地浏览器
  --json          以 JSON 格式输出连接与状态信息
  -h, --help      显示 board 子命令帮助`;
  }

  if (sub === 'archive') {
    return isEn
      ? `Usage: flow-kit workflow archive [--target <dir>] [--window <days>] [--execute] [--json]

Batch archive closed workflow documents by family into workflow/archive/<month>/.

Options:
  --target <dir>    Target project root (default: current directory)
  --window <days>   Cooling window in days before archiving (default: 21)
  --execute         Perform git mv archive actions (default: dry-run preview)
  --json            Output archive candidates and results as JSON
  -h, --help        Show help for archive subcommand`
      : `用法：flow-kit workflow archive [--target <dir>] [--window <days>] [--execute] [--json]

按同名家族将已关单（终态）的 workflow 任务文档批量归档至 workflow/archive/<月份>/。

选项：
  --target <dir>    目标项目根目录（缺省为当前目录）
  --window <days>   归档冷却窗口天数（缺省为 21 天）
  --execute         实际执行 git mv 归档操作（缺省为 dry-run 预览）
  --json            以 JSON 格式输出候选与执行结果
  -h, --help        显示 archive 子命令帮助`;
  }

  if (sub === 'new' || sub === 'init-task' || sub === 'create') {
    return isEn
      ? `Usage: flow-kit workflow new --topic <kebab-case> [--level <L0|L1|L2|L3>] [--type <plan|intent|spec|incident>] [--module <name>] [--lite] [--target <dir>] [--dry-run] [--force] [--json]

Scaffold a standardized workflow task document with automated frontmatter, date stamping, and English kebab-case validation.

Options:
  --topic <name>    Task topic name in English kebab-case (required, e.g. user-avatar-upload)
  --level <level>   Task risk level: L0, L1, L2, L3 (default: L1)
  --type <type>     Document type: plan, intent, spec, incident (default: plan for L0/L1, intent for L2/L3)
  --module <name>   Target module name (default: from .agents/config/workflow-modules.txt, or pipeline)
  --lite            Generate 3-section lite plan for L0/L1 tasks
  --target <dir>    Target project root (default: current directory)
  --dry-run         Preview document path, frontmatter, and content without writing to disk
  --force           Overwrite existing document if it already exists
  --json            Output result as structured JSON
  -h, --help        Show help for new subcommand

Aliases:
  flow-kit workflow init-task ...
  flow-kit workflow create ...`
      : `用法：flow-kit workflow new --topic <kebab-case> [--level <L0|L1|L2|L3>] [--type <plan|intent|spec|incident>] [--module <name>] [--lite] [--target <dir>] [--dry-run] [--force] [--json]

脚手架自动化创建标准化 workflow 任务文档，自动注入 frontmatter 结构、日期与模块，并强制校验纯英文连字符命名。

选项：
  --topic <name>    英文小写连字符命名（必填，如 user-avatar-upload）
  --level <level>   任务风险级别：L0、L1、L2、L3（缺省为 L1）
  --type <type>     文档类型：plan、intent、spec、incident（缺省：L0/L1 为 plan，L2/L3 为 intent）
  --module <name>   所属模块（缺省自动读取 .agents/config/workflow-modules.txt 或 pipeline）
  --lite            生成 L0/L1 精简三节版 plan
  --target <dir>    目标项目根目录（缺省为当前目录）
  --dry-run         仅预览文档路径、frontmatter 与正文，不写盘
  --force           若目标文件已存在则强制覆盖
  --json            以结构化 JSON 格式输出结果
  -h, --help        显示 new 子命令帮助

别名：
  flow-kit workflow init-task ...
  flow-kit workflow create ...`;
  }

  if (sub === 'step' || sub === 'next') {
    return isEn
      ? `Usage: flow-kit pipeline step [--run <id>] [--target <dir>] [--triage <triage>] [--delegated <quote>] [--files <files>] [--parallel <list>] [--retry <n>] [--gate <script>] [--done] [--json]

Advance the pipeline execution state machine to the next phase boundary or resume with instructions.

Options:
  --run <id>          Run ID to advance (default: latest active run)
  --step              Pause at next phase boundary (default when invoked as step)
  --triage <triage>   Triage decision override (e.g. "kind=fix level=L1 module=...")
  --delegated <quote> User explicit confirmation quote for approval gates
  --files <files>     Comma-separated list of affected files
  --parallel <list>   Parallel task list (e.g. "task1,task2")
  --retry <n>         Maximum retry cap for gate repair loops
  --gate <script>     Specific gate script to verify
  --done              Force mark current stage as done
  --target <dir>      Target project root (default: current directory)
  --json              Output execution result as JSON
  -h, --help          Show help for step subcommand

Aliases:
  flow-kit pipeline next ...
  flow-kit workflow step ...
  flow-kit workflow next ...`
      : `用法：flow-kit pipeline step [--run <id>] [--target <dir>] [--triage <工单>] [--delegated <原话>] [--files <文件>] [--parallel <列表>] [--retry <上限>] [--gate <门脚本>] [--done] [--json]

推进 pipeline 闭环状态机单步执行至下一阶段边界，或携带参数恢复断点继续执行。

选项：
  --run <id>          目标 Run ID（缺省自动取最新活跃 Run）
  --step              在下一阶段边界主动停机等待（step 子命令缺省启用）
  --triage <工单>     分流判定覆写（如 "kind=fix level=L1 module=..."）
  --delegated <原话>  用户显式授权确认原话（满足确认门阻断）
  --files <文件>      本次变更涉及的文件列表（逗号分隔）
  --parallel <列表>   并发任务切片（如 "task1,task2"）
  --retry <上限>      质量修复回环重试上限
  --gate <门脚本>     指定运行的质量门禁脚本
  --done              强制标记当前阶段为完成
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出执行结果
  -h, --help          显示 step 子命令帮助

别名：
  flow-kit pipeline next ...
  flow-kit workflow step ...
  flow-kit workflow next ...`;
  }

  if (sub === 'start') {
    return isEn
      ? `Usage: flow-kit pipeline start "<requirement>" [--hint <hint>] [--step] [--force-queue] [--target <dir>] [--json]

Start a new pipeline run for a requirement string and initialize execution state machine.

Options:
  <requirement>       User requirement description (required positional argument)
  --hint <hint>       Initial triage hints (e.g. "kind=feature level=L1 module=core")
  --step              Pause at the first stop boundary (triage work-order)
  --force-queue       Bypass queue limit brake if active runs exceed threshold
  --target <dir>      Target project root (default: current directory)
  --json              Output execution result as JSON
  -h, --help          Show help for start subcommand

Aliases:
  flow-kit workflow start ...`
      : `用法：flow-kit pipeline start "<需求原文>" [--hint <提示>] [--step] [--force-queue] [--target <dir>] [--json]

针对输入的需求原文创建新的流水线 Run，并初始化闭环状态机。

选项：
  <需求原文>          用户需求描述原文（必填位置参数）
  --hint <提示>       初始分流提示（如 "kind=feature level=L1 module=core"）
  --step              在首个停机点（分流工单）暂停等待
  --force-queue       当活跃任务数超限时强制入队绕过队列熔断
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出执行结果
  -h, --help          显示 start 子命令帮助

别名：
  flow-kit workflow start ...`;
  }

  if (sub === 'abort') {
    return isEn
      ? `Usage: flow-kit pipeline abort --run <id> [--to <superseded|cancelled>] [--delegated <quote>] [--target <dir>] [--json]

Safely abort an active pipeline run and mark associated approved documents.

Options:
  --run <id>          Target Run ID to abort (required)
  --to <status>       Target abort status: superseded or cancelled (default: cancelled)
  --delegated <quote> Confirmation quote or reason for aborting
  --target <dir>      Target project root (default: current directory)
  --json              Output abort result as JSON
  -h, --help          Show help for abort subcommand

Aliases:
  flow-kit workflow abort ...`
      : `用法：flow-kit pipeline abort --run <id> [--to <superseded|cancelled>] [--delegated <原话>] [--target <dir>] [--json]

安全放弃活跃中的流水线任务，并将相关已批准文档置为放弃态。

选项：
  --run <id>          待放弃的目标 Run ID（必填）
  --to <状态>         放弃终态：superseded 或 cancelled（缺省：cancelled）
  --delegated <原话>  放弃理由或用户确认授权原话
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出执行结果
  -h, --help          显示 abort 子命令帮助

别名：
  flow-kit workflow abort ...`;
  }

  if (sub === 'watchdog') {
    return isEn
      ? `Usage: flow-kit pipeline watchdog [--target <dir>] [--strict] [--circuit-break <runId>] [--reason <reason>] [--to <to>] [--json]

Inspect pipeline health, detect deadlock / oscillation / heartbeat timeout, or execute emergency circuit breaking.

Options:
  --target <dir>              Target project root (default: current directory)
  --strict                    Strict mode: exit with code 1 if critical alerts are detected
  --circuit-break <runId>     Execute emergency circuit break for the specified run (alias: --break)
  --reason <reason>           Reason for circuit break
  --to <status>               Target abort status for circuit break (default: cancelled)
  --json                      Output watchdog inspection or circuit break result as JSON
  -h, --help                  Show help for watchdog subcommand

Aliases:
  flow-kit workflow watchdog ...`
      : `用法：flow-kit pipeline watchdog [--target <dir>] [--strict] [--circuit-break <runId>] [--reason <原因>] [--to <状态>] [--json]

巡检流水线健康状态，检测死循环震荡、心跳超时、全局停机信号，或对失控任务执行紧急熔断。

选项：
  --target <dir>              目标项目根目录（缺省为当前目录）
  --strict                    严格模式：当存在致命级（critical）异常告警时以退出码 1 退出
  --circuit-break <runId>     对指定 Run ID 执行紧急熔断与强行中断（别名：--break）
  --reason <原因>             紧急熔断原因说明
  --to <状态>                 熔断目标状态（缺省：cancelled）
  --json                      以 JSON 格式输出巡检或熔断结果
  -h, --help                  显示 watchdog 子命令帮助

别名：
  flow-kit workflow watchdog ...`;
  }

  if (sub === 'scope' || sub === 'diff-scope' || sub === 'check-scope') {
    return isEn
      ? `Usage: flow-kit workflow scope [plan-path] [--base <sha>] [--staged] [--strict] [--target <dir>] [--json]
  flow-kit pipeline diff-scope [plan-path] [--base <sha>] [--staged] [--strict] [--target <dir>] [--json]

Reconcile change scope and semantic sandbox against plan declarations to prevent scope creep.

Options:
  [plan-path]         Target plan path (default: auto-detected active plan in workflow/plans/)
  --plan <path>       Explicit plan path
  --base <sha>        Compare against specific commit sha (base..HEAD)
  --staged            Compare only git staged changes
  --strict            Strict mode: exit with code 1 if out-of-scope files or sandbox violations exist
  --target <dir>      Target project root (default: current directory)
  --json              Output scope and sandbox analysis as JSON
  -h, --help          Show help for scope subcommand

Aliases:
  flow-kit workflow diff-scope ...
  flow-kit pipeline diff-scope ...`
      : `用法：flow-kit workflow scope [计划路径] [--base <sha>] [--staged] [--strict] [--target <dir>] [--json]
  flow-kit pipeline diff-scope [计划路径] [--base <sha>] [--staged] [--strict] [--target <dir>] [--json]

对账计划声明改动面与 Git 实际变更集，结合语义沙箱检测未声明越界文件与符号级破坏，防止改动蔓延。

选项：
  [计划路径]          目标 Plan 文件路径（缺省：自动查找 workflow/plans/ 下活跃计划）
  --plan <路径>       显式指定 Plan 文件路径
  --base <sha>        与指定 commit sha 比对已提交变更（base..HEAD）
  --staged            仅比对暂存区变更
  --strict            严格模式：当存在越界文件或沙箱违规时以退出码 1 退出
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出范围对账与沙箱分析结果
  -h, --help          显示 scope 子命令帮助

别名：
  flow-kit workflow diff-scope ...
  flow-kit pipeline diff-scope ...`;
  }

  if (sub === 'test-impact' || sub === 'impact-tests' || sub === 'test-target') {
    return isEn
      ? `Usage: flow-kit workflow test-impact [--plan <path>] [--base <sha>] [--staged] [--files <a,b>] [--run] [--strict] [--target <dir>] [--json]
  flow-kit pipeline test-impact [--plan <path>] [--base <sha>] [--staged] [--files <a,b>] [--run] [--strict] [--target <dir>] [--json]

Analyze dependency topology against changes or plan scope to compute and selectively run impacted tests.

Options:
  --plan <path>       Target plan path to predict test impact from declared scope (default: active plan if clean)
  --base <sha>        Compare against specific commit sha (base..HEAD)
  --staged            Compare only git staged changes
  --files <a,b>       Explicit comma-separated list of changed files
  --run               Directly execute the suggested test command for impacted tests
  --strict            Strict mode: exit with code 1 if safety fallback triggered or warnings exist
  --target <dir>      Target project root (default: current directory)
  --json              Output test impact selection decision as JSON
  -h, --help          Show help for test-impact subcommand

Aliases:
  flow-kit workflow impact-tests ...
  flow-kit workflow test-target ...
  flow-kit pipeline test-impact ...`
      : `用法：flow-kit workflow test-impact [--plan <路径>] [--base <sha>] [--staged] [--files <a,b>] [--run] [--strict] [--target <dir>] [--json]
  flow-kit pipeline test-impact [--plan <路径>] [--base <sha>] [--staged] [--files <a,b>] [--run] [--strict] [--target <dir>] [--json]

分析源码与测试依赖拓扑，基于实际 Git 改动或 Plan 声明改动面逆向计算受影响测试集并支持动态执行。

选项：
  --plan <路径>       目标 Plan 文件路径（缺省在工作区无修改时自动探测活跃计划并预测测试面）
  --base <sha>        与指定 commit sha 比对变更（base..HEAD）
  --staged            仅比对暂存区变更
  --files <a,b>       显式指定逗号分隔的变更文件清单
  --run               直接执行针对受影响测试用例的测试命令
  --strict            严格模式：当触碰安全兜底回退全量或存在未知依赖告警时以退出码 1 退出
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出测试影响决策与拓扑数据
  -h, --help          显示 test-impact 子命令帮助

别名：
  flow-kit workflow impact-tests ...
  flow-kit workflow test-target ...
  flow-kit pipeline test-impact ...`;
  }

  if (sub === 'handoff' || sub === 'card' || sub === 'sheet') {
    return isEn
      ? `Usage: flow-kit workflow handoff [create|list|show] [--plan <path>] [--from <role>] [--to <role>] [--task <name>] [--summary <text>] [--run <id>] [--out <path>] [--strict] [--dry-run] [--target <dir>] [--json]
  flow-kit pipeline handoff [create|list|show] [options]

Extract task context, touch-set, and open checklist items into a structured handoff card for seamless session resumption.

Sub-actions:
  create              Generate or update a handoff card (default)
  list                List existing handoff cards in workflow/handoffs/
  show [card|task]    Display details of the specified or latest handoff card

Options:
  --plan <path>       Associate with plan file (default: active plan in workflow/plans/)
  --from <role>       Source role handing off context (default: lead)
  --to <role>         Target role receiving context (default: coder)
  --task <name>       Explicit task identifier or topic
  --summary <text>    Summary of completed work and context
  --assumptions <str> Key architectural assumptions or constraints
  --run <id>          Link to active or completed pipeline run
  --out <path>        Custom output card file path (default: workflow/handoffs/YYYY-MM-DD-<task>.md)
  --strict            Strict mode: fail on secret leaks or suspicious prompt injections
  --dry-run           Preview card content without writing to disk
  --target <dir>      Target project root (default: current directory)
  --json              Output handoff data as JSON
  -h, --help          Show help for handoff subcommand

Aliases:
  flow-kit workflow card ...
  flow-kit pipeline handoff ...`
      : `用法：flow-kit workflow handoff [create|list|show] [--plan <路径>] [--from <角色>] [--to <角色>] [--task <名称>] [--summary <摘要>] [--run <id>] [--out <路径>] [--strict] [--dry-run] [--target <dir>] [--json]
  flow-kit pipeline handoff [create|list|show] [选项]

将当前活跃任务上下文、代码触碰集与遗留待办自动萃取为符合规范的任务交接卡片，一键衔接新会话。

子动作：
  create              生成或更新交接卡片（缺省）
  list                列出 workflow/handoffs/ 下已有的交接卡片
  show [卡片|任务]    查看指定或最新的交接卡片详情

选项：
  --plan <路径>       关联的 Plan 路径（缺省自动探测 workflow/plans/ 活跃计划）
  --from <角色>       交接发起角色（缺省：lead）
  --to <角色>         交接收取角色（缺省：coder）
  --task <名称>       显式指定任务代号或主题
  --summary <摘要>    已完成工作与上下文摘要
  --assumptions <说明>关键架构假设或契约约束
  --run <id>          关联的流水线 Run ID
  --out <路径>        自定义交接卡片输出路径（缺省：workflow/handoffs/YYYY-MM-DD-<task>.md）
  --strict            严格模式：检测到敏感凭证泄露或可疑注入指令时以退出码 1 拦截
  --dry-run           仅预览交接卡片内容，不写盘
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出交接卡片数据
  -h, --help          显示 handoff 子命令帮助

别名：
  flow-kit workflow card ...
  flow-kit pipeline handoff ...`;
  }

  if (sub === 'dag') {
    return isEn
      ? `Usage: flow-kit workflow dag <run|status|resume|graph|inspect|abort|presets|init|ci-report> [options]
  flow-kit pipeline dag <run|status|resume|graph|inspect|abort|presets|init|ci-report> [options]

Declarative multi-agent DAG pipeline engine: parse pipeline definitions, execute nodes with bounded concurrency, resume interrupted runs, scaffold presets, and generate CI gate reports.

Sub-actions:
  run <pipeline.json>       Parse and execute a DAG pipeline (--dry-run validates topology only)
  status [--run <id>]       List all DAG runs, or show the status board for one run (default)
  resume [--run <id>]       Resume a run from its on-disk snapshot (default: latest run)
  graph <pipeline.json>     Render the pipeline topology graph (--format ascii|mermaid)
  inspect <id>              Show snapshot details for a run (--node <nid> for a single node)
  abort --run <id>          Terminate a DAG run (--reason <r> records why)
  presets                   List built-in declarative DAG pipeline preset templates
  init [--preset <name>]    Scaffold a standard DAG pipeline definition (--with-contracts, --out, --force)
  ci-report [--run <id>]    Evaluate a DAG run for CI gate verdict (--strict, --markdown, --out)

Options:
  --run <id>        Target run ID (used by status/resume/abort/run/ci-report)
  --node <nid>      Inspect a single node (used by inspect)
  --preset <name>   Preset template name (used by init, default: feature-delivery)
  --out <path>      Output file path (used by init/ci-report)
  --with-contracts  Also initialize default agent-contracts.json if missing (used by init)
  --force           Overwrite existing pipeline definition (used by init)
  --strict          Fail with exit code 1 if no DAG runs exist or tickets truncated (used by ci-report)
  --markdown        Render CI summary as GitHub/GitLab Markdown (used by ci-report)
  --format <fmt>    Graph render format: ascii or mermaid (used by graph, default: ascii)
  --reason <r>      Abort reason (used by abort)
  --dry-run               Validate topology and render the execution order without running (used by run)
  --self-heal             Enable autonomous self-healing & dynamic replanning on node failure (used by run)
  --max-healing-depth <n> Max self-healing attempts per node (default: 1)
  --max-healing-budget <n> Max total self-healing attempts across pipeline (default: 3)
  --isolate               Run concurrent nodes in isolated git worktrees with merge arbitration (alias: --worktree)
  --merge-strategy <mode> Merge conflict strategy: fail-fast (default), ours, theirs
  --keep-worktrees        Retain all node worktrees after run for inspection
  --allow-dirty           Allow starting isolated run on a dirty workspace (branches from HEAD)
  --target <dir>    Target project root (default: current directory)
  --json            Output result as JSON
  -h, --help        Show help for dag subcommand

Examples:
  flow-kit workflow dag presets
  flow-kit workflow dag init --preset parallel-refactor --with-contracts
  flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json
  flow-kit workflow dag run pipeline.json --dry-run
  flow-kit workflow dag status
  flow-kit workflow dag ci-report --strict --markdown --out dag-summary.md
  flow-kit workflow dag resume --run dag-1730-abc123
  flow-kit workflow dag graph pipeline.json --format mermaid
  flow-kit workflow dag inspect dag-1730-abc123
  flow-kit pipeline dag abort --run dag-1730-abc123 --reason "requirement changed"`
      : `用法：flow-kit workflow dag <run|status|resume|graph|inspect|abort|presets|init|ci-report> [选项]
  flow-kit pipeline dag <run|status|resume|graph|inspect|abort|presets|init|ci-report> [选项]

声明式多智能体 DAG 流水线引擎：解析流水线定义、按并发上限调度节点执行、断点续跑、预置模板脚手架与 CI 门禁桥接报告。

子动作：
  run <pipeline.json>       解析并执行 DAG 流水线（--dry-run 仅校验拓扑不执行）
  status [--run <id>]       列出全部 DAG 运行，或查看指定 Run 状态看板（缺省）
  resume [--run <id>]       从磁盘快照断点续跑指定 Run（缺省取最新 Run）
  graph <pipeline.json>     渲染流水线拓扑图（--format ascii|mermaid）
  inspect <id>              查看指定 Run 快照详情（--node <nid> 查看单节点）
  abort --run <id>          终止指定 DAG 运行（--reason <r> 记录原因）
  presets                   列出内置多智能体 DAG 流水线预置模板
  init [--preset <name>]    脚手架生成标准 DAG 流水线定义（--with-contracts、--out、--force）
  ci-report [--run <id>]    评估 DAG 运行产出 CI 门禁裁决（--strict、--markdown、--out）

选项：
  --run <id>        目标 Run ID（status/resume/abort/run/ci-report 使用）
  --node <nid>      查看单节点详情（inspect 使用）
  --preset <name>   预置模板名称（init 使用，缺省 feature-delivery）
  --out <path>      输出文件路径（init/ci-report 使用）
  --with-contracts  缺失时同步生成默认 agent-contracts.json（init 使用）
  --force           覆盖已存在的流水线定义文件（init 使用）
  --strict          严格模式：无运行记录或工单截断时返回非零退出码（ci-report 使用）
  --markdown        以 GitHub/GitLab Markdown 格式输出报告（ci-report 使用）
  --format <fmt>    图渲染格式：ascii 或 mermaid（graph 使用，缺省 ascii）
  --reason <r>      终止原因（abort 使用）
  --dry-run               仅校验拓扑并渲染执行序，不实际执行（run 使用）
  --self-heal             节点失败时启用自主自愈与动态重规划（run 使用）
  --max-healing-depth <n> 单节点最大自愈重试深度（缺省：1）
  --max-healing-budget <n> 整条流水线总自愈预算上限（缺省：3）
  --isolate               启用节点级 Git worktree 并发沙箱隔离与合并仲裁（别名：--worktree）
  --merge-strategy <策略> 并发文件合并冲突仲裁策略：fail-fast（缺省）、ours、theirs
  --keep-worktrees        运行结束后保留全部节点 worktree 目录供事后排查
  --allow-dirty           允许在存在未提交改动的主工作区上基于 HEAD 启动隔离运行
  --target <dir>    目标项目根目录（缺省为当前目录）
  --json            以 JSON 格式输出结果
  -h, --help        显示 dag 子命令帮助

示例：
  flow-kit workflow dag presets
  flow-kit workflow dag init --preset parallel-refactor --with-contracts
  flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json
  flow-kit workflow dag run pipeline.json --dry-run
  flow-kit workflow dag status
  flow-kit workflow dag ci-report --strict --markdown --out dag-summary.md
  flow-kit workflow dag resume --run dag-1730-abc123
  flow-kit workflow dag graph pipeline.json --format mermaid
  flow-kit workflow dag inspect dag-1730-abc123
  flow-kit pipeline dag abort --run dag-1730-abc123 --reason "需求变更"`;
  }

  if (sub === 'worktree' || sub === 'worktrees' || sub === 'wt') {
    return isEn
      ? `Usage: flow-kit workflow worktree <list|inspect|prune> [options]
  flow-kit pipeline worktree <list|inspect|prune> [options]

Concurrent DAG git worktree sandbox manager & merge arbiter ledger: list active/retained sandboxes, inspect merge records, and prune orphaned worktrees.

Sub-actions:
  list [--run <id>]                      List managed DAG worktrees and their registration/retention status (default)
  inspect [--run <id>]                   Inspect worktree isolation & merge arbitration ledger for a run (default: latest run)
  prune [--run <id>] [--all] [--dry-run] Safely remove retained/orphaned DAG worktrees and prune git metadata

Options:
  --run <id>          Target DAG run ID
  --all               Include all managed worktrees when pruning (including active/retained)
  --dry-run           Preview worktrees to be pruned without deleting them
  --target <dir>      Target project root (default: current directory)
  --json              Output result as JSON
  -h, --help          Show help for worktree subcommand

Examples:
  flow-kit workflow worktree list
  flow-kit workflow worktree inspect --run dag-1730-abc123
  flow-kit workflow worktree prune --dry-run
  flow-kit workflow worktree prune --all`
      : `用法：flow-kit workflow worktree <list|inspect|prune> [选项]
  flow-kit pipeline worktree <list|inspect|prune> [选项]

多智能体 DAG 并发 Git Worktree 沙箱托管与合并仲裁台账：查看托管沙箱状态、巡检三方合并与冲突账本、安全回收残留或孤儿工作树。

子动作：
  list [--run <id>]                      列出当前托管中的 DAG worktree 沙箱与状态（缺省）
  inspect [--run <id>]                   巡检指定 Run 的 worktree 隔离与合并仲裁账本（缺省取最新 Run）
  prune [--run <id>] [--all] [--dry-run] 安全回收遗留/孤儿 DAG worktree 并执行 git worktree prune

选项：
  --run <id>          目标 DAG Run ID
  --all               清理全部托管 worktree（含保留/冲突现场）
  --dry-run           仅预览待回收的 worktree 列表，不实际删除
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出结果
  -h, --help          显示 worktree 子命令帮助

示例：
  flow-kit workflow worktree list
  flow-kit workflow worktree inspect --run dag-1730-abc123
  flow-kit workflow worktree prune --dry-run
  flow-kit workflow worktree prune --all`;
  }

  if (sub === 'heal' || sub === 'healing') {
    return isEn
      ? `Usage: flow-kit workflow heal <diagnose|inspect|prescriptions> [options]
  flow-kit pipeline heal <diagnose|inspect|prescriptions> [options]

Autonomous self-healing & dynamic replanning engine: failure pattern classification, repair subgraphs, healing history, and cross-run prescription flywheel.

Sub-actions:
  diagnose --node <id> [--run <id>]      Diagnose node failure, classify root pattern, and prescribe healing plan
  inspect [--run <id>]                   Inspect self-healing event history and injected subgraphs (default: latest run)
  prescriptions [--category <c>] [--sync] Inspect or sync cross-run self-healing prescriptions (.agents/notes/prescriptions.json)

Options:
  --run <id>          Target DAG run ID (default: latest run)
  --node <id>         Target node ID to diagnose (used by diagnose)
  --category <cat>    Filter prescriptions by category (used by prescriptions)
  --sync              Distill and sync historical DAG healing records into prescription store
  --target <dir>      Target project root (default: current directory)
  --json              Output result as JSON
  -h, --help          Show help for heal subcommand

Examples:
  flow-kit workflow heal inspect
  flow-kit workflow heal inspect --run dag-1730-abc123
  flow-kit workflow heal diagnose --node test-unit --run dag-1730-abc123
  flow-kit workflow heal prescriptions --sync`
      : `用法：flow-kit workflow heal <diagnose|inspect|prescriptions> [选项]
  flow-kit pipeline heal <diagnose|inspect|prescriptions> [选项]

多智能体流水线自主自愈与动态重规划引擎：故障特征模式分类、自愈子图注入、自愈历史巡检与跨运行处方进化飞轮。

子动作：
  diagnose --node <id> [--run <id>]      诊断失败节点，分析故障模式特征并生成推荐自愈方案
  inspect [--run <id>]                   巡检指定 Run 发生的自愈事件记录与子图注入明细（缺省取最新 Run）
  prescriptions [--category <c>] [--sync] 查看或同步跨运行自愈处方库（.agents/notes/prescriptions.json）

选项：
  --run <id>          目标 DAG Run ID（缺省取最新 Run）
  --node <id>         待诊断的目标节点 ID（diagnose 使用）
  --category <cat>    按故障类别过滤处方（prescriptions 使用）
  --sync              从历史 DAG 自愈记录蒸馏并同步至跨运行处方库
  --target <dir>      目标项目根目录（缺省为当前目录）
  --json              以 JSON 格式输出结果
  -h, --help          显示 heal 子命令帮助

示例：
  flow-kit workflow heal inspect
  flow-kit workflow heal inspect --run dag-1730-abc123
  flow-kit workflow heal diagnose --node test-unit --run dag-1730-abc123
  flow-kit workflow heal prescriptions --sync`;
  }

  if (sub === 'ticket' || sub === 'tickets' || sub === 'tkt') {
    return isEn
      ? `Usage: flow-kit workflow ticket <list|inspect|distill> [options]
  flow-kit pipeline ticket <list|inspect|distill> [options]

Agent ticket protocol & dynamic context distillation system: inspect tickets, role perspectives, token budgets, and preview context slices.

Sub-actions:
  list [--run <id>]                      List tickets generated by DAG runs (default: latest run)
  inspect <ticket-id> [--run <id>]       Show detailed ticket information, deliverables, and rejection history
  distill --node <id> [--run <id>]       Preview distilled context projected for target node/role

Options:
  --run <id>        Target DAG run ID
  --node <id>       Target DAG node ID (used by distill)
  --role <role>     Target role perspective override (coder, tester, reviewer, governor)
  --budget <chars>  Token budget character limit (default: 8000)
  --target <dir>    Target project root (default: current directory)
  --json            Output result as JSON
  -h, --help        Show help for ticket subcommand

Examples:
  flow-kit workflow ticket list
  flow-kit workflow ticket list --run dag-1730-abc123
  flow-kit workflow ticket inspect tkt-20261201-step-a-1234abcd
  flow-kit workflow ticket distill --node coder-node --run dag-1730-abc123
  flow-kit workflow ticket distill --node reviewer-node --role reviewer`
      : `用法：flow-kit workflow ticket <list|inspect|distill> [选项]
  flow-kit pipeline ticket <list|inspect|distill> [选项]

智能工单协同协议与上下文动态蒸馏系统：查看工单流转、角色视差投影、Token 预算消耗与上游上下文切片预览。

子动作：
  list [--run <id>]                      列出 DAG 运行生成的全部工单（缺省取最新 Run）
  inspect <ticket-id> [--run <id>]       查看指定工单详细信息、交付物与打回重修历史
  distill --node <id> [--run <id>]       实时预览投影给目标节点/角色的蒸馏上下文切片

选项：
  --run <id>        目标 DAG Run ID
  --node <id>       目标节点 ID（distill 使用）
  --role <role>     覆盖角色视差投影（coder, tester, reviewer, governor）
  --budget <chars>  Token 预算字符上限（缺省 8000）
  --target <dir>    目标项目根目录（缺省为当前目录）
  --json            以 JSON 格式输出结果
  -h, --help        显示 ticket 子命令帮助

示例：
  flow-kit workflow ticket list
  flow-kit workflow ticket list --run dag-1730-abc123
  flow-kit workflow ticket inspect tkt-20261201-step-a-1234abcd
  flow-kit workflow ticket distill --node coder-node --run dag-1730-abc123
  flow-kit workflow ticket distill --node reviewer-node --role reviewer`;
  }


  return isEn
    ? `Usage:
  flow-kit workflow <check|build|status|board|archive|new|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [options]
  flow-kit pipeline <check|build|status|board|archive|new|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [options]

Subcommands:
  check        Verify orchestration specs, state machine closure, and index consistency (default)
  build        Generate or update workflow/INDEX.md active layers and task projections
  status       Display active workflow documents, task projections, and pipeline run status
  board        Launch or connect to the workflow live visual dashboard (web board)
  archive      Batch archive closed workflow document families into archive directories
  new          Scaffold a new workflow task document with automated frontmatter (alias: init-task, create)
  step         Advance pipeline state machine to next phase boundary (alias: next)
  start        Start a new pipeline run for a requirement
  abort        Safely abort an active pipeline run
  watchdog     Inspect pipeline health, detect deadlocks/timeouts, or execute emergency circuit break
  scope        Reconcile change scope and semantic sandbox against plan (alias: diff-scope)
  test-impact  Analyze test impact and selectively run tests (alias: impact-tests, test-target)
  handoff      Extract context, touch-set, and todos into task handoff card (alias: card)
  dag          Declarative multi-agent DAG pipeline engine (run/status/resume/graph/inspect/abort)
  ticket       Agent ticket protocol & dynamic context distillation (list/inspect/distill)
  heal         Autonomous self-healing & dynamic replanning (diagnose/inspect)
  worktree     Concurrent DAG worktree sandbox & merge arbiter (list/inspect/prune)
  help         Show this help message or help for a specific subcommand

Options:
  --target <dir>     Target project root (default: current directory)
  --json             Output result as JSON
  --strict           Strict mode: fail on warnings (for check) or critical alerts (for watchdog)
  --dry-run          Preview generation diff without writing to disk (for build/new/handoff)
  --lang zh-CN|en    Language for help output
  --help, -h         Show help

Examples:
  flow-kit workflow check
  flow-kit workflow build --dry-run
  flow-kit workflow status
  flow-kit workflow board --no-open
  flow-kit workflow archive --window 21
  flow-kit workflow new --topic fix-token-expiry --level L1
  flow-kit pipeline step
  flow-kit pipeline start "optimize sql query latency"
  flow-kit pipeline abort --run 2026-11-30-query-latency
  flow-kit pipeline watchdog --strict
  flow-kit workflow scope
  flow-kit workflow scope workflow/plans/my-feature.md --strict
  flow-kit workflow test-impact
  flow-kit workflow test-impact --run
  flow-kit workflow test-impact --plan workflow/plans/my-feature.md
  flow-kit pipeline test-impact --strict
  flow-kit workflow handoff
  flow-kit workflow handoff --to reviewer --strict
  flow-kit workflow handoff list
  flow-kit workflow handoff show
  flow-kit workflow help step`
    : `用法：
  flow-kit workflow <check|build|status|board|archive|new|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [选项]
  flow-kit pipeline <check|build|status|board|archive|new|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [选项]

子命令：
  check        校验编排脚本规范、状态机闭包契约与索引一致性（缺省）
  build        生成或刷新 workflow/INDEX.md 活跃层索引与任务投影
  status       查看当前活跃文档、任务投影与流水线执行状态
  board        启动或接入本地可视化工作流看板（Web 只读面板）
  archive      按同名家族批量归档已关单终态文档至 workflow/archive/
  new          脚手架创建标准化 workflow 任务文档（别名：init-task、create）
  step         单步推进流水线状态机至下一边界或恢复断点（别名：next）
  start        针对需求原文创建并启动新的流水线 Run
  abort        安全放弃活跃中的流水线任务并将文档归档至放弃态
  watchdog     巡检流水线健康、检测死循环/停滞超时或执行紧急熔断
  scope        对账计划声明改动面与语义沙箱护栏，防止改动蔓延（别名：diff-scope）
  test-impact  分析源码拓扑并动态选测受影响用例（别名：impact-tests、test-target）
  handoff      萃取上下文、改动面与待办至任务交接卡片（别名：card）
  dag          声明式多智能体 DAG 流水线引擎（run/status/resume/graph/inspect/abort）
  ticket       智能工单协同协议与上下文动态蒸馏系统（list/inspect/distill）
  heal         流水线自愈与自适应动态重规划引擎（diagnose/inspect）
  worktree     DAG 并发 Worktree 沙箱隔离与合并仲裁管理（list/inspect/prune）
  help         显示帮助信息或指定子命令的帮助

选项：
  --target <dir>     目标项目根目录（缺省为当前目录）
  --json             以 JSON 格式输出结果
  --strict           严格模式：遇告警（check）或致命异常（watchdog）返回非零退出码
  --dry-run          仅预览生成差异，不写盘（用于 build/new/handoff）
  --lang zh-CN|en    帮助信息输出语言
  --help, -h         显示帮助信息

示例：
  flow-kit workflow check
  flow-kit workflow build --dry-run
  flow-kit workflow status
  flow-kit workflow board --no-open
  flow-kit workflow archive --window 21
  flow-kit workflow new --topic fix-token-expiry --level L1
  flow-kit pipeline step
  flow-kit pipeline start "优化 SQL 查询延迟"
  flow-kit pipeline abort --run 2026-11-30-query-latency
  flow-kit pipeline watchdog --strict
  flow-kit workflow scope
  flow-kit workflow scope workflow/plans/my-feature.md --strict
  flow-kit workflow test-impact
  flow-kit workflow test-impact --run
  flow-kit workflow test-impact --plan workflow/plans/my-feature.md
  flow-kit pipeline test-impact --strict
  flow-kit workflow handoff
  flow-kit workflow handoff --to reviewer --strict
  flow-kit workflow handoff list
  flow-kit workflow handoff show
  flow-kit workflow help step`;
}

function renderIncident({ topic, level = 'L1', module = 'general', date }) {
  const fm = `---\n状态: open\n级别: ${level}\n发现: ${date}\n来源: self\n影响环境: none\n模块: ${module}\n---\n`;
  const body = `# INCIDENT — ${date} ${topic}
<!-- 复制为 YYYY-MM-DD-<主题>.md；线上或实测发现的功能缺陷都记录，历史 BUG 可回填 -->
<!-- frontmatter 受限子集（2026-09-13）：状态∈open/fixed/closed（严格枚举，附注写备注键）；级别∈L1/L2/L3；闭环引擎启用前的回填件加一行 \`流程: legacy\`（豁免级别/配对检查）；正文不再写状态/级别/发现行 -->
<!-- 归因两键（2026-10-11 incident-attribution 起新建件必填，check-loop 检查 24 校验）：锚前存量不回填；「来源」是缺陷发现方（供来源×环境交叉表机器复算，替代逐件人工判读），「影响环境」写实际触达环境（未触达写 none） -->

## 时间线
- <发现 → 定位 → 止血 → 恢复，带时刻>
- 用户确认：草稿过目通过（${date}）

## 影响面
- <页面 / 接口 / 数据范围>

## 根因
<一句话；深层原因另起一行>

## 为什么之前没拦住
<门禁 / 测试 / 规范各查一遍：哪一层本可以拦住>

## 复盘三件套（缺一不可）

> 目的：让事故真正回到 Plan，不让「防复发」承诺停留在文档里。模块已逐步上线，事故可能来自 dev / staging / prod 任一环境。

1. 结构性修复
   - 修复 commit：<SHA + 改动文件清单>
   - 影响环境：dev / staging / prod（已上线模块若波及 prod，需附影响用户数 / 持续时长 / 是否回滚）
   - 是否需要新 intent：
     - 是 → ../intents/${date}-${topic}.md（根因属「门禁缺位 / 规范未落地 / 系统性问题」时强制立，即使结构性修复已完成）
     - 否 → 理由：<根因属实现 bug、单点修复已完成，且已有规范条目覆盖>

2. 防复发验证（必须落到自动化用例或回归清单条目，禁止只写「已人工验证」）
   - 自动化用例：tests/<测试文件>（<用例名 / 数量>）
   - 或 test 步骤：.agents/commands/stages.md Test 章 + <具体操作>
   - 或回归清单条目：workflow/regression-checklist.md（防复发验证节追加一行）

3. 规范条目（必须有可追溯的落点）
   - 落点（多选）：AGENTS.md <章节> / 包内运行时脚本（\`flow-kit run\`，上游工程包）/ .agents/skills/<skill> / .agents/commands/<cmd> / 回归清单 §<章节>
   - 引用：commit <SHA> / 文件:<路径>#L<行>
   - 若无新增条目，理由：<已有条目覆盖，说明条目位置>
`;
  return fm + body;
}

// suggestedCommand 是 shell 风格展示串，但执行走 shell:false 数组参数：拼串时含空白路径加引号，
// 执行前按引号还原为单个参数，避免路径断裂与 shell 元字符注入。
function splitCommandString(cmd) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (const ch of String(cmd)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ' ' || ch === '\t') {
      if (cur !== '') {
        parts.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur !== '') parts.push(cur);
  return parts;
}

const quoteCommandArg = (p) => (/\s/.test(p) ? `"${p}"` : p);

function runScript({ scriptFile, target, args = [], isJson = false }) {
  const result = spawnSync(process.execPath, [scriptFile, ...args], {
    cwd: target,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      FLOW_KIT_PROJECT_ROOT: target,
      FLOW_KIT_RUNTIME_SCRIPTS: RUNTIME_SCRIPTS,
      FLOW_KIT_TARGET: target,
    },
  });
  if (result.error) {
    const err = new Error(`workflow script execution failed: ${result.error.message}`);
    err.code = 'IO';
    throw err;
  }
  return result;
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
  const isJson = flag(args, 'json');
  const isStrict = flag(args, 'strict');

  const wfDir = path.join(target, 'workflow');
  const pipelinesDir = path.join(target, '.agents', 'pipelines');
  const pipelineCfg = path.join(target, '.agents', 'config', 'pipeline.json');

  switch (subcommand) {
    case 'check':
    case 'verify':
    case 'lint': {
      const hasWf = fs.existsSync(wfDir);
      const hasPipelines = fs.existsSync(pipelinesDir);

      if (!hasWf && !hasPipelines) {
        if (isJson) {
          console.log(JSON.stringify({ ok: true, skipped: true, reason: 'no workflow or pipelines directory' }, null, 2));
        } else {
          console.log(t('workflow.checkSkipped'));
        }
        return 0;
      }

      let pipelinesResult = null;
      let stateResult = null;
      let indexResult = null;
      let ok = true;

      // 1. Lint .agents/pipelines/*.md
      if (hasPipelines) {
        const script = path.join(RUNTIME_SCRIPTS, 'workflows-check.mjs');
        if (fs.existsSync(script)) {
          const res = runScript({ scriptFile: script, target, args: ['--root', target, ...(isJson ? ['--json'] : [])], isJson });
          if (isJson) {
            try {
              pipelinesResult = JSON.parse(res.stdout);
            } catch {
              pipelinesResult = { ok: res.status === 0, raw: res.stdout };
            }
            if (pipelinesResult.errorCount > 0 || res.status !== 0) ok = false;
            if (isStrict && pipelinesResult.warningCount > 0) ok = false;
          } else {
            if (res.stdout) process.stdout.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            if (res.status !== 0) ok = false;
            if (isStrict && res.stdout.includes('⚠️')) ok = false;
          }
        } else {
          const err = new Error(`workflow script not found: ${script}`);
          err.code = 'UNKNOWN_SCRIPT';
          throw err;
        }
      }

      // 2. Check pipeline state closure if pipeline.json exists
      if (fs.existsSync(pipelineCfg)) {
        const script = path.join(RUNTIME_SCRIPTS, 'check-pipeline-state.mjs');
        if (fs.existsSync(script)) {
          const res = runScript({ scriptFile: script, target, args: ['--root', target, ...(isJson ? ['--json'] : [])], isJson });
          if (isJson) {
            try {
              stateResult = JSON.parse(res.stdout);
            } catch {
              stateResult = { ok: res.status === 0, raw: res.stdout };
            }
            if (res.status !== 0 || (stateResult && stateResult.ok === false)) ok = false;
          } else {
            if (res.stdout) process.stdout.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            if (res.status !== 0) ok = false;
          }
        } else {
          const err = new Error(`workflow script not found: ${script}`);
          err.code = 'UNKNOWN_SCRIPT';
          throw err;
        }
      }

      // 3. Check workflow/INDEX.md consistency if workflow/ exists
      if (hasWf) {
        const script = path.join(RUNTIME_SCRIPTS, 'gen-workflow-index.mjs');
        if (fs.existsSync(script)) {
          const res = runScript({ scriptFile: script, target, args: ['--check'], isJson });
          if (isJson) {
            indexResult = {
              ok: res.status === 0,
              summary: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
            };
            if (res.status !== 0) ok = false;
          } else {
            if (res.stdout) process.stdout.write(res.stdout);
            if (res.stderr) process.stderr.write(res.stderr);
            if (res.status !== 0) ok = false;
          }
        } else {
          const err = new Error(`workflow script not found: ${script}`);
          err.code = 'UNKNOWN_SCRIPT';
          throw err;
        }
      }

      if (isJson) {
        console.log(JSON.stringify({
          ok,
          exitCode: ok ? 0 : 1,
          strict: isStrict,
          checks: {
            pipelines: pipelinesResult,
            pipelineState: stateResult,
            workflowIndex: indexResult,
          },
        }, null, 2));
        return ok ? 0 : 1;
      }

      if (ok) {
        console.log(t('workflow.checkOk'));
        return 0;
      }
      return 1;
    }

    case 'build':
    case 'gen':
    case 'index': {
      if (!fs.existsSync(wfDir)) {
        const err = new Error(t('error.workflowDirMissing', { dir: wfDir }));
        err.code = 'TARGET_MISSING';
        throw err;
      }
      const script = path.join(RUNTIME_SCRIPTS, 'gen-workflow-index.mjs');
      if (!fs.existsSync(script)) {
        const err = new Error(`workflow script not found: ${script}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }
      const dryRun = flag(args, 'dry-run');
      const passArgs = dryRun ? ['--dry-run'] : [];
      const res = runScript({ scriptFile: script, target, args: passArgs, isJson });

      if (isJson) {
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status,
          dryRun,
          output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      if (res.status === 0 && !dryRun) {
        console.log(t('workflow.buildOk'));
      }
      return res.status ?? 1;
    }

    case 'status': {
      // 活跃状态单源取数（2026-09-25 enum-single-source）：经唯一读取器加载即校验，fail-loud
      const { ENUMS } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'workflow-enums.mjs')).href);
      const wfStatus = scanWorkflowDocs(target, {
        doc: new Set(ENUMS['doc.status.active']),
        incident: new Set(ENUMS['incident.status.active']),
      });
      const pipeStatus = scanPipelineRuns(target);
      const pipelinesDirExists = fs.existsSync(pipelinesDir);
      let pipelineSpecs = [];
      if (pipelinesDirExists) {
        try {
          pipelineSpecs = fs.readdirSync(pipelinesDir).filter((f) => f.endsWith('.md') && !f.startsWith('_'));
        } catch {
          // ignore
        }
      }

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          workflow: wfStatus,
          pipelines: {
            configured: pipelinesDirExists,
            specs: pipelineSpecs,
          },
          execution: pipeStatus,
        }, null, 2));
        return 0;
      }

      console.log(t('workflow.statusTitle'));
      if (wfStatus) {
        const docSummary = isEn
          ? `  Workflow documents: ${wfStatus.activeCount} active | ${wfStatus.archivedCount} archived`
          : `  工作流文档：活跃 ${wfStatus.activeCount} 篇 ｜ 档案 ${wfStatus.archivedCount} 篇`;
        console.log(docSummary);
        for (const doc of wfStatus.activeDocs) {
          console.log(`    - [${doc.type.toUpperCase()}] ${doc.name} (${doc.level || 'L?'}, ${doc.status}) ${doc.title ? `— ${doc.title}` : ''}`);
        }
      } else {
        console.log(isEn ? '  Workflow documents: (no workflow/ directory)' : '  工作流文档：（未发现 workflow/ 目录）');
      }

      const pipeSummary = isEn
        ? `  Pipeline specs: ${pipelineSpecs.length} defined (.agents/pipelines/)`
        : `  流水线编排：已定义 ${pipelineSpecs.length} 份编排规范（.agents/pipelines/）`;
      console.log(pipeSummary);

      if (pipeStatus.activeRun) {
        const r = pipeStatus.activeRun;
        console.log(isEn
          ? `  Execution: Active run ${r.runId} [stage=${r.stage}, stopType=${r.stopType}]${r.inFlight ? ' (in-flight)' : ''}`
          : `  执行状态：活跃 Run ${r.runId} [阶段=${r.stage}, 停机点=${r.stopType}]${r.inFlight ? ' (执行中)' : ''}`);
        if (r.requirement) {
          console.log(`    - Requirement: ${r.requirement}`);
        }
      } else {
        console.log(isEn
          ? `  Execution: No active run (${pipeStatus.historyCount} history records)`
          : `  执行状态：无活跃运行中 Run（共 ${pipeStatus.historyCount} 条历史记录）`);
      }

      return 0;
    }

    case 'board':
    case 'web': {
      const boardDir = path.join(target, '.agents', 'board');
      if (!fs.existsSync(boardDir) || !fs.existsSync(path.join(boardDir, 'index.html'))) {
        const err = new Error(t('error.boardAssetsMissing'));
        err.code = 'TARGET_MISSING';
        throw err;
      }
      const script = path.join(RUNTIME_SCRIPTS, 'ensure-board.mjs');
      if (!fs.existsSync(script)) {
        const err = new Error(`workflow script not found: ${script}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }
      const passArgs = [];
      const portVal = args.port || args['port'];
      if (portVal) {
        passArgs.push('--port', String(portVal));
      }
      if (flag(args, 'no-open')) {
        passArgs.push('--no-open');
      }
      const res = runScript({ scriptFile: script, target, args: passArgs, isJson });
      if (isJson) {
        const output = (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim();
        const mUrl = output.match(/https?:\/\/127\.0\.0\.1:\d+/);
        const mPid = output.match(/pid\s+(\d+)/);
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status,
          url: mUrl ? mUrl[0] : null,
          pid: mPid ? Number(mPid[1]) : null,
          output,
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.status ?? 1;
    }

    case 'archive':
    case 'sweep': {
      if (!fs.existsSync(wfDir)) {
        const err = new Error(t('error.workflowDirMissing', { dir: wfDir }));
        err.code = 'TARGET_MISSING';
        throw err;
      }
      const script = path.join(RUNTIME_SCRIPTS, 'archive-sweep.mjs');
      if (!fs.existsSync(script)) {
        const err = new Error(`workflow script not found: ${script}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }
      const passArgs = [];
      const windowVal = args.window ?? args['window'];
      if (windowVal !== undefined && windowVal !== null && windowVal !== '') {
        passArgs.push(`--window=${windowVal}`);
      }
      const execute = flag(args, 'execute');
      if (execute) {
        passArgs.push('--execute');
      }
      const res = runScript({ scriptFile: script, target, args: passArgs, isJson });
      if (isJson) {
        const output = (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim();
        const candMatch = output.match(/候选\s+(\d+)\s+篇\s*\/\s*(\d+)\s+族/);
        const windowMatch = output.match(/窗口\s+(\d+)\s+天/);
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status,
          execute,
          windowDays: windowMatch ? Number(windowMatch[1]) : (windowVal ? Number(windowVal) : 21),
          candidates: candMatch ? Number(candMatch[1]) : 0,
          families: candMatch ? Number(candMatch[2]) : 0,
          output,
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.status ?? 1;
    }

    case 'new':
    case 'init-task':
    case 'create': {
      const topic = args.topic || args['topic'];
      if (!topic || typeof topic !== 'string' || !topic.trim()) {
        const err = new Error(t('error.workflowNewMissingTopic'));
        err.code = 'BAD_ARGS';
        throw err;
      }
      const cleanTopic = topic.trim();
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(cleanTopic)) {
        const err = new Error(t('error.workflowNewInvalidTopic', { topic: cleanTopic }));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const rawLevel = args.level || args['level'] || 'L1';
      const level = String(rawLevel).toUpperCase();
      if (!['L0', 'L1', 'L2', 'L3'].includes(level)) {
        const err = new Error(t('error.workflowNewInvalidLevel', { level: rawLevel }));
        err.code = 'BAD_ARGS';
        throw err;
      }

      let type = String(args.type || args['type'] || '').toLowerCase();
      if (!type) {
        type = (level === 'L0' || level === 'L1') ? 'plan' : 'intent';
      } else {
        if (!['plan', 'intent', 'spec', 'incident'].includes(type)) {
          const err = new Error(t('error.workflowNewInvalidType', { type }));
          err.code = 'BAD_ARGS';
          throw err;
        }
      }

      let moduleName = args.module || args['module'] || '';
      if (!moduleName) {
        const modFile = path.join(target, '.agents', 'config', 'workflow-modules.txt');
        if (fs.existsSync(modFile)) {
          try {
            const lines = fs.readFileSync(modFile, 'utf8')
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((l) => l && !l.startsWith('#'));
            if (lines.length > 0) {
              moduleName = lines[0];
            }
          } catch {}
        }
      }
      if (!moduleName) {
        moduleName = type === 'incident' ? 'general' : 'pipeline';
      }

      const dirMap = {
        plan: 'plans',
        intent: 'intents',
        spec: 'specs',
        incident: 'incidents',
      };
      const today = new Date().toISOString().slice(0, 10);
      const fileName = `${today}-${cleanTopic}.md`;
      const relPath = `workflow/${dirMap[type]}/${fileName}`;
      const absPath = path.join(target, 'workflow', dirMap[type], fileName);

      const force = flag(args, 'force');
      const dryRun = flag(args, 'dry-run');

      if (fs.existsSync(absPath) && !force && !dryRun) {
        const err = new Error(t('error.workflowNewFileExists', { file: relPath }));
        err.code = 'FILE_EXISTS';
        throw err;
      }

      const lite = flag(args, 'lite') || level === 'L0';
      const notes = args.notes || args['notes'] || '';
      let content = '';

      if (type === 'plan') {
        const { renderPlan } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'fill-plan.mjs')).href);
        const res = renderPlan({ topic: cleanTopic, level, date: today, lite });
        content = res.body;
        if (moduleName !== 'pipeline') {
          content = content.replace(/^模块:\s*pipeline$/m, `模块: ${moduleName}`);
        }
      } else if (type === 'intent') {
        const { renderIntent } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'fill-intent.mjs')).href);
        const res = renderIntent({ topic: cleanTopic, module: moduleName, level, notes, date: today });
        content = res.body;
      } else if (type === 'spec') {
        const { renderSpec } = await import(pathToFileURL(path.join(RUNTIME_SCRIPTS, 'fill-spec.mjs')).href);
        const res = renderSpec({ topic: cleanTopic, level, date: today });
        content = res.body;
        if (moduleName !== 'pipeline') {
          content = content.replace(/^模块:\s*pipeline$/m, `模块: ${moduleName}`);
        }
      } else if (type === 'incident') {
        content = renderIncident({ topic: cleanTopic, level, module: moduleName, date: today });
      }

      if (dryRun) {
        if (isJson) {
          console.log(JSON.stringify({
            ok: true,
            dryRun: true,
            file: relPath,
            absolutePath: absPath,
            type,
            level,
            module: moduleName,
            topic: cleanTopic,
            content,
          }, null, 2));
          return 0;
        }
        console.log(isEn
          ? `[dry-run] Would create ${relPath} (type: ${type}, level: ${level}, module: ${moduleName})`
          : `[dry-run] 将生成 ${relPath}（类型: ${type}，级别: ${level}，模块: ${moduleName}）`);
        console.log('\n' + content);
        return 0;
      }

      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, content, 'utf8');

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          dryRun: false,
          file: relPath,
          absolutePath: absPath,
          type,
          level,
          module: moduleName,
          topic: cleanTopic,
        }, null, 2));
        return 0;
      }

      console.log(t('workflow.newCreated', { file: relPath, type, level, module: moduleName }));
      return 0;
    }

    case 'step':
    case 'next': {
      const pipelineScript = fs.existsSync(path.join(target, '.agents', 'scripts', 'pipeline-run.mjs'))
        ? path.join(target, '.agents', 'scripts', 'pipeline-run.mjs')
        : path.join(RUNTIME_SCRIPTS, 'pipeline-run.mjs');
      if (!fs.existsSync(pipelineScript)) {
        const err = new Error(`workflow script not found: ${pipelineScript}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }

      const passArgs = ['next'];
      if (subcommand === 'step' || flag(args, 'step')) {
        passArgs.push('--step');
      }
      const runId = args.run || (positionalAfterSub.length > 0 ? positionalAfterSub[0] : null);
      if (runId) passArgs.push('--run', String(runId));
      if (args.triage) passArgs.push('--triage', String(args.triage));
      if (args.delegated) passArgs.push('--delegated', String(args.delegated));
      if (args.files) passArgs.push('--files', String(args.files));
      if (args.parallel) passArgs.push('--parallel', String(args.parallel));
      if (args.retry !== undefined && args.retry !== null && args.retry !== '') {
        passArgs.push('--retry', String(args.retry));
      }
      if (args.gate) passArgs.push('--gate', String(args.gate));
      if (flag(args, 'done')) passArgs.push('--done');
      if (flag(args, 'interactive-gate')) passArgs.push('--interactive-gate');
      if (args['review-downgrade']) passArgs.push('--review-downgrade', String(args['review-downgrade']));
      if (flag(args, 'dual-review')) passArgs.push('--dual-review');
      if (flag(args, 'heterogeneous')) passArgs.push('--heterogeneous');

      const res = runScript({ scriptFile: pipelineScript, target, args: passArgs, isJson });
      if (isJson) {
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status ?? 0,
          command: subcommand,
          output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.status ?? 0;
    }

    case 'start': {
      const pipelineScript = fs.existsSync(path.join(target, '.agents', 'scripts', 'pipeline-run.mjs'))
        ? path.join(target, '.agents', 'scripts', 'pipeline-run.mjs')
        : path.join(RUNTIME_SCRIPTS, 'pipeline-run.mjs');
      if (!fs.existsSync(pipelineScript)) {
        const err = new Error(`workflow script not found: ${pipelineScript}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }

      const req = args.req || args.requirement || (positionalAfterSub.length > 0 ? positionalAfterSub.join(' ') : '');
      if (!req || !req.trim()) {
        const err = new Error(t('error.pipelineStartMissingRequirement'));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const passArgs = ['start', req.trim()];
      if (args.hint) passArgs.push('--hint', String(args.hint));
      if (flag(args, 'step')) passArgs.push('--step');
      if (flag(args, 'force-queue')) passArgs.push('--force-queue');

      const res = runScript({ scriptFile: pipelineScript, target, args: passArgs, isJson });
      if (isJson) {
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status ?? 0,
          command: 'start',
          output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.status ?? 0;
    }

    case 'abort': {
      const pipelineScript = fs.existsSync(path.join(target, '.agents', 'scripts', 'pipeline-run.mjs'))
        ? path.join(target, '.agents', 'scripts', 'pipeline-run.mjs')
        : path.join(RUNTIME_SCRIPTS, 'pipeline-run.mjs');
      if (!fs.existsSync(pipelineScript)) {
        const err = new Error(`workflow script not found: ${pipelineScript}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }

      const runId = args.run || (positionalAfterSub.length > 0 ? positionalAfterSub[0] : null);
      if (!runId) {
        const err = new Error(t('error.pipelineAbortMissingRun'));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const passArgs = ['abort', '--run', String(runId)];
      if (args.to) passArgs.push('--to', String(args.to));
      if (args.delegated) passArgs.push('--delegated', String(args.delegated));

      const res = runScript({ scriptFile: pipelineScript, target, args: passArgs, isJson });
      if (isJson) {
        console.log(JSON.stringify({
          ok: res.status === 0,
          exitCode: res.status ?? 0,
          command: 'abort',
          output: (res.stdout + (res.stderr ? '\n' + res.stderr : '')).trim(),
        }, null, 2));
        return res.status === 0 ? 0 : 1;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.status ?? 0;
    }

    case 'watchdog': {
      const wdScriptFile = path.join(RUNTIME_SCRIPTS, 'board-watchdog.mjs');
      if (!fs.existsSync(wdScriptFile)) {
        const err = new Error(`workflow script not found: ${wdScriptFile}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }

      const { inspectWatchdog, executeCircuitBreak } = await import(pathToFileURL(wdScriptFile).href);

      let targetRunId = typeof args['circuit-break'] === 'string' ? args['circuit-break'] : (typeof args['break'] === 'string' ? args['break'] : null);
      if (!targetRunId && (flag(args, 'circuit-break') || flag(args, 'break')) && positionalAfterSub.length > 0) {
        targetRunId = positionalAfterSub[0];
      }

      if (targetRunId) {
        const reason = args.reason || (isEn ? 'Manual circuit break via flow-kit watchdog' : '通过 flow-kit watchdog 执行手动紧急熔断');
        const to = args.to || 'cancelled';
        try {
          const result = await executeCircuitBreak(targetRunId, {
            root: target,
            reason,
            to,
            scriptsDir: RUNTIME_SCRIPTS,
          });
          if (isJson) {
            console.log(JSON.stringify({
              ok: true,
              action: 'circuit_break',
              result,
            }, null, 2));
            return 0;
          }
          console.log(t('workflow.watchdogCircuitBreakSuccess', { runId: targetRunId, reason }));
          return 0;
        } catch (cbErr) {
          if (isJson) {
            console.log(JSON.stringify({
              ok: false,
              action: 'circuit_break',
              error: cbErr.message,
            }, null, 2));
            return 1;
          }
          console.error(t('error.watchdogCircuitBreakFailed', { error: cbErr.message }));
          return 1;
        }
      }

      const runs = loadPipelineRuns(target);
      const inspection = inspectWatchdog(runs, { root: target, now: Date.now() });

      if (isJson) {
        console.log(JSON.stringify(inspection, null, 2));
        const failStrict = isStrict && inspection.criticalAlerts > 0;
        return failStrict ? 1 : 0;
      }

      console.log(t('workflow.watchdogTitle'));
      const badge = inspection.status === 'ok'
        ? `🟢 ${isEn ? 'Healthy' : '健康'} (Score: ${inspection.summary.healthScore}/100)`
        : inspection.status === 'warning'
          ? `🟡 ${isEn ? 'Warning' : '告警'} (Score: ${inspection.summary.healthScore}/100)`
          : `🔴 ${isEn ? 'Critical' : '致命风险'} (Score: ${inspection.summary.healthScore}/100)`;
      console.log(`  ${isEn ? 'Status' : '状态'}：${badge}`);

      const sum = inspection.summary;
      console.log(isEn
        ? `  Runs: ${sum.totalRuns} total | ${sum.activeRuns} active | ${sum.healthyRuns} healthy | ${sum.stalledRuns} stalled | ${sum.circuitBrokenRuns} circuit-broken`
        : `  流水线统计：总计 ${sum.totalRuns} ｜ 活跃 ${sum.activeRuns} ｜ 健康 ${sum.healthyRuns} ｜ 停滞 ${sum.stalledRuns} ｜ 熔断中断 ${sum.circuitBrokenRuns}`);

      if (inspection.alerts && inspection.alerts.length > 0) {
        console.log(isEn ? `\n  Alerts (${inspection.alerts.length}):` : `\n  异常告警（${inspection.alerts.length}）：`);
        for (const a of inspection.alerts) {
          const sevTag = a.severity === 'critical' ? '[CRITICAL]' : '[WARNING]';
          console.log(`    - ${sevTag} [${a.type}] Run: ${a.runId} (${a.stage}) — ${a.message}`);
          if (a.suggestedAction) {
            console.log(`      ${isEn ? 'Suggested action' : '建议处置'}: ${a.suggestedAction}`);
          }
        }
      } else {
        console.log(isEn
          ? '  No active deadlocks, oscillations, or heartbeat timeouts detected.'
          : '  未发现死循环、震荡或心跳超时等异常情况。');
      }

      if (isStrict && inspection.criticalAlerts > 0) {
        return 1;
      }
      return 0;
    }

    case 'scope':
    case 'diff-scope':
    case 'check-scope': {
      let planPath = args.plan || (positionalAfterSub.length > 0 ? positionalAfterSub[0] : null);
      if (!planPath) {
        planPath = findActivePlan(target);
      }
      if (!planPath) {
        if (isJson) {
          console.log(JSON.stringify({ ok: false, error: t('error.workflowScopeNoPlan') }, null, 2));
          return 1;
        }
        const err = new Error(t('error.workflowScopeNoPlan'));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const absPlanPath = path.isAbsolute(planPath) ? planPath : path.join(target, planPath);
      if (!fs.existsSync(absPlanPath) || !fs.statSync(absPlanPath).isFile()) {
        if (isJson) {
          console.log(JSON.stringify({ ok: false, error: t('error.workflowScopePlanNotFound', { file: planPath }) }, null, 2));
          return 1;
        }
        const err = new Error(t('error.workflowScopePlanNotFound', { file: planPath }));
        err.code = 'BAD_ARGS';
        throw err;
      }

      const relPlanPath = path.relative(target, absPlanPath).replace(/\\/g, '/');

      const checkScopeScript = path.join(RUNTIME_SCRIPTS, 'check-scope.mjs');
      const sandboxScript = path.join(RUNTIME_SCRIPTS, 'semantic-sandbox.mjs');

      if (!fs.existsSync(checkScopeScript)) {
        const err = new Error(`workflow script not found: ${checkScopeScript}`);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }

      const { extractDeclared, WHITELIST_RE, matches } = await import(pathToFileURL(checkScopeScript).href);
      let parsePlanSymbolRules = null;
      let hasSymbolRules = null;
      let verifySemanticSandbox = null;

      if (fs.existsSync(sandboxScript)) {
        try {
          const mod = await import(pathToFileURL(sandboxScript).href);
          parsePlanSymbolRules = mod.parsePlanSymbolRules;
          hasSymbolRules = mod.hasSymbolRules;
          verifySemanticSandbox = mod.verifySemanticSandbox;
        } catch {
          // sandbox optional if loading fails
        }
      }

      const planContent = fs.readFileSync(absPlanPath, 'utf8');
      const declared = extractDeclared(absPlanPath);

      let changed = [];
      let source = 'worktree';
      const baseSha = args.base || null;
      const stagedOnly = flag(args, 'staged');

      if (baseSha) {
        source = `${baseSha}..HEAD`;
        const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', `${baseSha}..HEAD`], { cwd: target, encoding: 'utf8' });
        if (r.status !== 0) {
          const err = new Error(r.stderr || 'git diff failed');
          err.code = 'IO';
          throw err;
        }
        changed = r.stdout.split(/\r?\n/).filter(Boolean);
      } else if (stagedOnly) {
        source = 'staged';
        const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', '--cached'], { cwd: target, encoding: 'utf8' });
        if (r.status !== 0) {
          const err = new Error(r.stderr || 'git diff failed');
          err.code = 'IO';
          throw err;
        }
        changed = r.stdout.split(/\r?\n/).filter(Boolean);
      } else {
        source = 'worktree';
        const r = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], { cwd: target, encoding: 'utf8' });
        if (r.status !== 0) {
          const err = new Error(r.stderr || 'git status failed');
          err.code = 'IO';
          throw err;
        }
        changed = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
          const body = l.slice(3);
          const ren = body.match(/.* -> (.*)$/);
          return (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1');
        });
      }

      changed = [...new Set(changed.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];

      const norm = (p) => String(p).replace(/\\/g, '/');
      const outOfScope = changed.filter((f) => !WHITELIST_RE.test(norm(f)) && !declared.some((df) => matches(norm(f), df)));
      const inScope = changed.filter((f) => WHITELIST_RE.test(norm(f)) || declared.some((df) => matches(norm(f), df)));
      const notLanded = declared.filter((df) => !changed.some((f) => matches(norm(f), df)));

      let sandboxViolations = [];
      if (parsePlanSymbolRules && hasSymbolRules && verifySemanticSandbox) {
        const symbolRules = parsePlanSymbolRules(planContent);
        if (hasSymbolRules(symbolRules) || flag(args, 'sandbox')) {
          const sandboxRes = verifySemanticSandbox({
            root: target,
            gitBaseSha: baseSha || 'HEAD',
            changedFiles: changed,
            rules: {
              allowedSymbols: symbolRules.allowedSymbols,
              frozenSymbols: symbolRules.frozenSymbols,
              fileFreezeExports: symbolRules.fileFreezeExports,
            },
          });
          sandboxViolations = sandboxRes.violations || [];
        }
      }

      let blastRadius = 'LOW';
      if (sandboxViolations.length > 0) {
        blastRadius = 'CRITICAL';
      } else if (outOfScope.length > 0) {
        const touchesCore = outOfScope.some((f) =>
          /^(package\.json|package-lock\.json|src\/kernel\/|src\/install\/|\.github\/|\.agents\/rules\/)/i.test(f)
        );
        blastRadius = touchesCore ? 'CRITICAL' : 'HIGH';
      } else if (notLanded.length > 0) {
        blastRadius = 'MEDIUM';
      } else {
        blastRadius = 'LOW';
      }

      const hasViolations = outOfScope.length > 0 || sandboxViolations.length > 0;
      const ok = !hasViolations;

      if (isJson) {
        console.log(JSON.stringify({
          ok,
          plan: relPlanPath,
          source,
          blastRadius,
          counts: {
            declared: declared.length,
            changed: changed.length,
            inScope: inScope.length,
            outOfScope: outOfScope.length,
            notLanded: notLanded.length,
            sandboxViolations: sandboxViolations.length,
          },
          declared,
          changed,
          inScope,
          outOfScope,
          notLanded,
          sandboxViolations,
          strict: isStrict,
        }, null, 2));
        if (isStrict && hasViolations) return 1;
        return 0;
      }

      console.log(isEn
        ? '▶ Change Scope & Semantic Sandbox Check'
        : '▶ 改动范围与语义沙箱对账（Scope & Sandbox Check）');
      console.log(`  ${isEn ? 'Plan' : '计划'}: ${relPlanPath}`);
      console.log(`  ${isEn ? 'Summary' : '概览'}: ${isEn ? 'Source' : '范围'}=${source} | ${isEn ? 'Declared' : '声明'}=${declared.length} | ${isEn ? 'Changed' : '变更'}=${changed.length} | ${isEn ? 'In-Scope' : '授权'}=${inScope.length} | ${isEn ? 'Out-of-Scope' : '越界'}=${outOfScope.length} | ${isEn ? 'Not-Landed' : '待落地'}=${notLanded.length}`);
      console.log(`  ${isEn ? 'Blast Radius Assessment' : '爆炸半径评级'}: ${blastRadius}`);

      if (inScope.length > 0) {
        console.log(`\n  ${isEn ? `Authorized Changes (In Scope, ${inScope.length}):` : `授权变更（In Scope，${inScope.length} 个）:`}`);
        for (const f of inScope) {
          console.log(`    ✔ ${f}`);
        }
      }

      if (outOfScope.length > 0) {
        console.log(`\n  ${isEn ? `Out of Scope Changes (Unauthorized, ${outOfScope.length}):` : `越界变更（Out of Scope，改了未声明，${outOfScope.length} 个）:`}`);
        for (const f of outOfScope) {
          console.log(`    ✖ ${f}`);
        }
      }

      if (notLanded.length > 0) {
        console.log(`\n  ${isEn ? `Not Landed Yet (Declared but untouched, ${notLanded.length}):` : `尚未落地（Not Landed，声明未变更，${notLanded.length} 个）:`}`);
        for (const f of notLanded) {
          console.log(`    - ${f}`);
        }
      }

      if (sandboxViolations.length > 0) {
        console.log(`\n  ${isEn ? `Semantic Sandbox Violations (${sandboxViolations.length}):` : `语义沙箱违规（${sandboxViolations.length} 项）:`}`);
        for (const v of sandboxViolations) {
          console.log(`    ✖ [${v.code}] ${v.filePath}: ${v.message}`);
        }
      }

      if (!hasViolations && notLanded.length === 0) {
        console.log(`\n  ${t('workflow.scopeAligned') || (isEn ? '✅ Change scope is fully aligned; no out-of-scope files or symbol violations detected.' : '✅ 改动范围完全对齐，未检测到越界件与符号破坏。')}`);
      } else if (!isStrict) {
        console.log(`\n  ${isEn ? '(advisory report -- use --strict to fail on violations)' : '（advisory 提示报告——使用 --strict 时存在越界件或沙箱违规将拦截）'}`);
      }

      if (isStrict && hasViolations) {
        return 1;
      }
      return 0;
    }

    case 'test-impact':
    case 'impact-tests':
    case 'test-target': {
      const explicitPlan = args.plan || (positionalAfterSub.length > 0 && (positionalAfterSub[0].endsWith('.md') || positionalAfterSub[0].includes('/')) ? positionalAfterSub[0] : null);
      const baseSha = args.base || null;
      const stagedOnly = flag(args, 'staged');
      const explicitFiles = args.files ? args.files.split(',').map((f) => String(f).trim().replace(/\\/g, '/')).filter(Boolean) : null;
      const shouldRun = flag(args, 'run') || flag(args, 'execute');

      const checkScopeScript = path.join(RUNTIME_SCRIPTS, 'check-scope.mjs');
      let extractDeclaredFn = null;
      if (fs.existsSync(checkScopeScript)) {
        try {
          const mod = await import(pathToFileURL(checkScopeScript).href);
          extractDeclaredFn = mod.extractDeclared;
        } catch {
          // optional helper
        }
      }

      let changed = [];
      let source = 'worktree';
      let planMeta = null;

      if (explicitFiles && explicitFiles.length > 0) {
        changed = explicitFiles;
        source = 'files';
      } else if (explicitPlan) {
        const absPlanPath = path.isAbsolute(explicitPlan) ? explicitPlan : path.join(target, explicitPlan);
        if (!fs.existsSync(absPlanPath) || !fs.statSync(absPlanPath).isFile()) {
          if (isJson) {
            console.log(JSON.stringify({ ok: false, error: t('error.workflowScopePlanNotFound', { file: explicitPlan }) }, null, 2));
            return 1;
          }
          const err = new Error(t('error.workflowScopePlanNotFound', { file: explicitPlan }));
          err.code = 'BAD_ARGS';
          throw err;
        }
        const rel = path.relative(target, absPlanPath).replace(/\\/g, '/');
        planMeta = { absPath: absPlanPath, relPath: rel };
        if (extractDeclaredFn) {
          changed = extractDeclaredFn(absPlanPath);
        }
        source = `plan:${rel}`;
      } else {
        if (baseSha) {
          source = `${baseSha}..HEAD`;
          const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', `${baseSha}..HEAD`], { cwd: target, encoding: 'utf8' });
          if (r.status !== 0) {
            const err = new Error(r.stderr || 'git diff failed');
            err.code = 'IO';
            throw err;
          }
          changed = r.stdout.split(/\r?\n/).filter(Boolean);
        } else if (stagedOnly) {
          source = 'staged';
          const r = spawnSync('git', ['-c', 'core.quotepath=off', 'diff', '--name-only', '--cached'], { cwd: target, encoding: 'utf8' });
          if (r.status !== 0) {
            const err = new Error(r.stderr || 'git diff failed');
            err.code = 'IO';
            throw err;
          }
          changed = r.stdout.split(/\r?\n/).filter(Boolean);
        } else {
          source = 'worktree';
          const r = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], { cwd: target, encoding: 'utf8' });
          if (r.status === 0) {
            changed = r.stdout.split(/\r?\n/).filter(Boolean).map((l) => {
              const body = l.slice(3);
              const ren = body.match(/.* -> (.*)$/);
              return (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1');
            });
          }
        }

        changed = [...new Set(changed.map((f) => String(f).replace(/\\/g, '/')).filter(Boolean))];

        // 若工作区干净无代码改动，且未显式指定文件，自动探测是否有在途 active plan 并预测测试面
        if (changed.length === 0) {
          const activePlan = findActivePlan(target);
          if (activePlan) {
            const absActive = path.isAbsolute(activePlan) ? activePlan : path.join(target, activePlan);
            if (fs.existsSync(absActive) && extractDeclaredFn) {
              const rel = path.relative(target, absActive).replace(/\\/g, '/');
              changed = extractDeclaredFn(absActive);
              source = `plan:${rel} (active)`;
              planMeta = { absPath: absActive, relPath: rel };
            }
          }
        }
      }

      // 寻找 dynamic-test-impact.mjs 脚本
      const scriptCandidates = [
        path.join(target, '.agents', 'scripts', 'dynamic-test-impact.mjs'),
        path.join(RUNTIME_SCRIPTS, 'dynamic-test-impact.mjs'),
      ];
      const dynamicScript = scriptCandidates.find((s) => fs.existsSync(s));

      if (!dynamicScript) {
        const msg = t('error.workflowTestImpactNoScript', { file: 'dynamic-test-impact.mjs' });
        if (isJson) {
          console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
          return 1;
        }
        const err = new Error(msg);
        err.code = 'UNKNOWN_SCRIPT';
        throw err;
      }

      // 执行选测分析
      const res = runScript({
        scriptFile: dynamicScript,
        target,
        args: ['--root', target, '--files', changed.join(','), '--json'],
        isJson: true,
      });

      let decision;
      try {
        decision = JSON.parse(res.stdout);
      } catch {
        const err = new Error(res.stderr || 'failed to parse test-impact output');
        err.code = 'IO';
        throw err;
      }

      // 推导测试执行命令
      let suggestedCommand = null;
      const hasPkg = fs.existsSync(path.join(target, 'package.json'));
      const hasPy = fs.existsSync(path.join(target, 'pyproject.toml')) || fs.existsSync(path.join(target, 'requirements.txt'));
      const hasGo = fs.existsSync(path.join(target, 'go.mod'));

      if (decision.mode === 'none') {
        suggestedCommand = null;
      } else if (decision.mode === 'full') {
        if (hasPkg) suggestedCommand = 'npm test';
        else if (hasPy) suggestedCommand = 'pytest';
        else if (hasGo) suggestedCommand = 'go test ./...';
        else suggestedCommand = 'npm test';
      } else if (decision.impactedTests && decision.impactedTests.length > 0) {
        if (hasPkg) {
          suggestedCommand = `node --test ${decision.impactedTests.map(quoteCommandArg).join(' ')}`;
        } else if (hasPy) {
          suggestedCommand = `pytest ${decision.impactedTests.map(quoteCommandArg).join(' ')}`;
        } else if (hasGo) {
          const dirs = [...new Set(decision.impactedTests.map((f) => path.posix.dirname(f)))];
          suggestedCommand = `go test ${dirs.map(quoteCommandArg).join(' ')}`;
        } else {
          suggestedCommand = `node --test ${decision.impactedTests.map(quoteCommandArg).join(' ')}`;
        }
      }

      let runResult = null;
      if (shouldRun) {
        if (decision.mode === 'none') {
          runResult = { executed: false, status: 0, reason: 'skipped (no tests impacted)' };
        } else if (suggestedCommand) {
          // win32 下 npm/pytest 等解析到 .cmd，shell:false 必然 ENOENT；按 source.mjs run() 的既有姿态
          // 在 win32 走带引号整串 + shell，POSIX 保持数组参数 + shell:false 的注入防护。
          let r;
          if (process.platform === 'win32') {
            r = spawnSync(suggestedCommand, { cwd: target, stdio: 'inherit', shell: true });
          } else {
            const sp = splitCommandString(suggestedCommand);
            r = spawnSync(sp[0], sp.slice(1), { cwd: target, stdio: 'inherit' });
          }
          const status = r.error ? 1 : (r.status ?? 0);
          runResult = { executed: !r.error, status, command: suggestedCommand };
        }
      }

      const hasSafetyFallback = decision.mode === 'full' && ((decision.warnings && decision.warnings.length > 0) || (decision.unmappedFiles && decision.unmappedFiles.length > 0));

      if (isJson) {
        console.log(JSON.stringify({
          ...decision,
          source,
          plan: planMeta,
          suggestedCommand,
          run: runResult,
          strict: isStrict,
        }, null, 2));
        if (runResult && runResult.status !== 0) return runResult.status;
        if (isStrict && hasSafetyFallback) return 1;
        return 0;
      }

      console.log(isEn
        ? '🧪 Test Impact Selection (flow-kit workflow test-impact)'
        : '🧪 智能测试影响分析与动态选测（Test Impact Selection）');
      console.log(`  ${isEn ? 'Source' : '变更来源'}: ${source} (${changed.length} ${isEn ? 'files' : '个文件'})`);
      console.log(`  ${isEn ? 'Mode' : '选测模式'}: ${decision.mode} (${decision.reason})`);
      console.log(`  ${isEn ? 'Coverage' : '覆盖概览'}: ${decision.impactedTests.length}/${decision.totalKnownTests} ${isEn ? 'tests' : '个用例'} | ${isEn ? 'Skipped' : '跳过'}=${decision.skippedTestsCount} (${(decision.accelerationRatio * 100).toFixed(1)}% ${isEn ? 'speedup' : '加速比'})`);

      if (decision.directImpactedTests && decision.directImpactedTests.length > 0) {
        console.log(`\n  ${isEn ? `Directly Impacted Tests (${decision.directImpactedTests.length}):` : `直接受影响测试（${decision.directImpactedTests.length} 个）:`}`);
        for (const t of decision.directImpactedTests) {
          console.log(`    ✔ ${t}`);
        }
      }

      if (decision.transitiveImpactedTests && decision.transitiveImpactedTests.length > 0) {
        console.log(`\n  ${isEn ? `Transitively Impacted Tests (${decision.transitiveImpactedTests.length}):` : `间接受影响测试（${decision.transitiveImpactedTests.length} 个）:`}`);
        for (const t of decision.transitiveImpactedTests) {
          console.log(`    ↻ ${t}`);
        }
      }

      if (decision.warnings && decision.warnings.length > 0) {
        console.log(`\n  ${isEn ? 'Warnings & Safety Fallbacks:' : '安全兜底与告警：'}`);
        for (const w of decision.warnings) {
          console.log(`    ⚠️ ${w}`);
        }
      }

      if (suggestedCommand) {
        console.log(`\n  ${isEn ? 'Suggested Test Command:' : '推荐测试命令:'}`);
        console.log(`    ${suggestedCommand}`);
      } else if (decision.mode === 'none') {
        console.log(`\n  ${t('workflow.testImpactSkipped') || (isEn ? '✅ Tests skipped (changes do not affect source or test files)' : '✅ 无需执行测试（变更不涉及源码与测试文件）')}`);
      }

      if (runResult) {
        if (runResult.status === 0) {
          console.log(`\n  ${t('workflow.testImpactRunPass') || (isEn ? '✅ Selected test execution passed' : '✅ 动态选测执行通过')}`);
        } else {
          console.log(`\n  ${t('workflow.testImpactRunFail', { code: runResult.status }) || (isEn ? `❌ Selected test execution failed (exit code: ${runResult.status})` : `❌ 动态选测执行失败（退出码: ${runResult.status}）`)}`);
          return runResult.status;
        }
      }

      if (isStrict && hasSafetyFallback) {
        return 1;
      }
      return 0;
    }

    case 'handoff':
    case 'card':
    case 'sheet': {
      const subAction = (positionalAfterSub[0] || '').toLowerCase();
      const isList = subAction === 'list';
      const isShow = subAction === 'show' || (subAction.endsWith('.md') && fs.existsSync(path.resolve(target, subAction)));
      const isDryRun = flag(args, 'dry-run');

      const handoffsDir = path.join(target, 'workflow', 'handoffs');

      // 1. List action
      if (isList) {
        const cards = [];
        if (fs.existsSync(handoffsDir)) {
          try {
            const files = fs.readdirSync(handoffsDir, { withFileTypes: true });
            for (const f of files) {
              if (!f.isFile() || !f.name.endsWith('.md') || f.name.startsWith('_')) continue;
              const fullPath = path.join(handoffsDir, f.name);
              try {
                const content = fs.readFileSync(fullPath, 'utf8');
                const { meta, title } = parseDocHeader(content);
                const stat = fs.statSync(fullPath);
                cards.push({
                  file: path.join('workflow', 'handoffs', f.name).replace(/\\/g, '/'),
                  id: meta.id || f.name.replace(/\.md$/, ''),
                  task: meta.task || meta.topic || 'general',
                  date: meta.date || '',
                  from: meta.from || 'unknown',
                  to: meta.to || 'unknown',
                  status: meta.status || 'ready',
                  title,
                  mtime: stat.mtimeMs,
                });
              } catch {
                continue;
              }
            }
          } catch {
            // ignore read error
          }
        }
        cards.sort((a, b) => b.mtime - a.mtime);

        if (isJson) {
          console.log(JSON.stringify({
            ok: true,
            total: cards.length,
            handoffs: cards,
          }, null, 2));
          return 0;
        }

        if (cards.length === 0) {
          console.log(t('workflow.handoffNone'));
          return 0;
        }

        console.log(t('workflow.handoffListTitle', { count: cards.length }));
        for (const c of cards) {
          console.log(`  - ${c.file}: ${c.from} ➔ ${c.to} [${c.status}] (task: ${c.task}${c.title ? `, ${c.title}` : ''})`);
        }
        return 0;
      }

      // 2. Show action
      if (subAction === 'show' || isShow) {
        const query = (subAction === 'show' ? positionalAfterSub[1] : subAction) || '';
        let targetCard = null;

        if (query) {
          const directAbs = path.isAbsolute(query) ? query : path.resolve(target, query);
          if (fs.existsSync(directAbs) && fs.statSync(directAbs).isFile()) {
            targetCard = directAbs;
          } else if (fs.existsSync(handoffsDir)) {
            const files = fs.readdirSync(handoffsDir).filter((f) => f.endsWith('.md'));
            let matched = files.find((f) => f === query || f === `${query}.md` || f.includes(query));
            if (!matched) {
              for (const f of files) {
                try {
                  const content = fs.readFileSync(path.join(handoffsDir, f), 'utf8');
                  const { meta } = parseDocHeader(content);
                  if (meta.id === query || meta.task === query) {
                    matched = f;
                    break;
                  }
                } catch {
                  // ignore
                }
              }
            }
            if (matched) {
              targetCard = path.join(handoffsDir, matched);
            }
          }
        } else if (fs.existsSync(handoffsDir)) {
          // Default: latest card
          const files = fs.readdirSync(handoffsDir, { withFileTypes: true })
            .filter((f) => f.isFile() && f.name.endsWith('.md') && !f.name.startsWith('_'))
            .map((f) => ({ name: f.name, path: path.join(handoffsDir, f.name), mtime: fs.statSync(path.join(handoffsDir, f.name)).mtimeMs }))
            .sort((a, b) => b.mtime - a.mtime);
          if (files.length > 0) {
            targetCard = files[0].path;
          }
        }

        if (!targetCard || !fs.existsSync(targetCard)) {
          const msg = t('error.workflowHandoffNotFound', { file: query || 'latest' });
          if (isJson) {
            console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
            return 1;
          }
          const err = new Error(msg);
          err.code = 'FILE_NOT_FOUND';
          throw err;
        }

        const rawContent = fs.readFileSync(targetCard, 'utf8');
        const { meta, title } = parseDocHeader(rawContent);

        if (isJson) {
          console.log(JSON.stringify({
            ok: true,
            file: path.relative(target, targetCard).replace(/\\/g, '/'),
            meta,
            title,
            content: rawContent,
          }, null, 2));
          return 0;
        }

        console.log(rawContent);
        return 0;
      }

      // 3. Create action (default or explicit create)
      const explicitPlan = args.plan
        || (positionalAfterSub.length > 0 && positionalAfterSub[0] !== 'create' && (positionalAfterSub[0].endsWith('.md') || positionalAfterSub[0].includes('plans/')) ? positionalAfterSub[0] : null);

      let planPath = explicitPlan;
      if (!planPath) {
        planPath = findActivePlan(target);
      }

      let planRel = null;
      let planMeta = {};
      let planTitle = '';
      let planContent = '';

      if (planPath) {
        const absPlan = path.isAbsolute(planPath) ? planPath : path.resolve(target, planPath);
        if (fs.existsSync(absPlan) && fs.statSync(absPlan).isFile()) {
          planRel = path.relative(target, absPlan).replace(/\\/g, '/');
          try {
            planContent = fs.readFileSync(absPlan, 'utf8');
            const parsed = parseDocHeader(planContent);
            planMeta = parsed.meta;
            planTitle = parsed.title;
          } catch {
            // ignore
          }
        }
      }

      // 提取 Checklist 项目
      const completedItems = [];
      const openItems = [];
      if (planContent) {
        for (const line of planContent.split(/\r?\n/)) {
          const mDone = line.match(/^\s*-\s*\[[xX]\]\s*(.+)$/);
          if (mDone) {
            completedItems.push(mDone[1].trim());
            continue;
          }
          const mTodo = line.match(/^\s*-\s*\[\s\]\s*(.+)$/);
          if (mTodo) {
            openItems.push(mTodo[1].trim());
            continue;
          }
        }
      }

      if (args.todos) {
        const extraTodos = String(args.todos).split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
        openItems.push(...extraTodos);
      }

      // 提取 Git 改动面
      const changedFiles = [];
      const modified = [];
      const addedAndUntracked = [];
      try {
        const r = spawnSync('git', ['-c', 'core.quotepath=off', 'status', '--porcelain', '-uall'], { cwd: target, encoding: 'utf8' });
        if (r.status === 0) {
          for (const l of r.stdout.split(/\r?\n/).filter(Boolean)) {
            const st = l.slice(0, 2);
            const body = l.slice(3);
            const ren = body.match(/.* -> (.*)$/);
            const f = (ren ? ren[1] : body).trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/');
            if (f.startsWith('workflow/handoffs/') || f.startsWith('.agents/handoffs/')) continue;
            changedFiles.push(f);
            if (st.includes('?') || st.includes('A')) {
              addedAndUntracked.push(f);
            } else {
              modified.push(f);
            }
          }
        }
      } catch {
        // git unavailable
      }

      // 若 git 无改动但 plan 声明了文件，提取作为触碰集备选
      if (changedFiles.length === 0 && planPath) {
        const absPlan = path.isAbsolute(planPath) ? planPath : path.resolve(target, planPath);
        const checkScopeScript = path.join(RUNTIME_SCRIPTS, 'check-scope.mjs');
        if (fs.existsSync(absPlan) && fs.existsSync(checkScopeScript)) {
          try {
            const mod = await import(pathToFileURL(checkScopeScript).href);
            if (mod.extractDeclared) {
              const declared = mod.extractDeclared(absPlan);
              if (declared && declared.length > 0) {
                for (const d of declared) {
                  changedFiles.push(d);
                  modified.push(d);
                }
              }
            }
          } catch {
            // ignore
          }
        }
      }

      // 任务代号与角色
      const explicitTask = args.task || args.topic;
      let taskSlug = explicitTask;
      if (!taskSlug) {
        if (planMeta.name) taskSlug = planMeta.name;
        else if (planRel) {
          const baseName = path.basename(planRel, '.md');
          taskSlug = baseName.replace(/^\d{4}-\d{2}-\d{2}-/, '');
        } else {
          taskSlug = 'task';
        }
      }
      taskSlug = String(taskSlug).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'task';

      const fromRole = args.from || 'lead';
      const toRole = args.to || 'coder';
      const date = new Date().toISOString().slice(0, 10);
      const handoffId = generateHandoffId();

      // 流水线 Run 链接
      let linkedRun = null;
      if (args.run) {
        linkedRun = { id: String(args.run) };
      } else {
        const pipelineStatus = scanPipelineRuns(target);
        if (pipelineStatus.activeRun) {
          linkedRun = pipelineStatus.activeRun;
        }
      }

      // 摘要与假设
      const rawSummary = args.summary
        ? String(args.summary).trim()
        : (planRel
          ? (isEn ? `Advancing task based on ${planRel}, partial verification complete, handing off pending todos.` : `基于计划 ${planRel} 推进中，已完成部分验证，交接剩余待办。`)
          : (isEn ? `Context convergence and task handoff for ${taskSlug}.` : `会话上下文收敛与任务交接（${taskSlug}）。`));

      const assumptions = args.assumptions
        ? String(args.assumptions).split(/[,;]/).map((s) => s.trim()).filter(Boolean)
        : [];

      // 污点与敏感信息扫描
      const taintSummary = scanTaint(rawSummary);
      const taintAssumptions = scanTaint(assumptions.join('\n'));
      const taintTodos = scanTaint(openItems.join('\n'));
      const allFindings = [...taintSummary.findings, ...taintAssumptions.findings, ...taintTodos.findings];

      const hasSecretLeak = allFindings.some((f) => f.type === 'SECRET_LEAK' || f.type === 'SECRET_FILE');
      const hasSuspiciousDirective = allFindings.some((f) => f.type === 'SUSPICIOUS_DIRECTIVE');

      if (hasSecretLeak || (isStrict && hasSuspiciousDirective)) {
        const detail = allFindings.map((f) => `${f.type}: ${f.name}`).join('; ');
        const errMsg = t('error.workflowHandoffTainted', { detail });
        if (isJson) {
          console.log(JSON.stringify({
            ok: false,
            error: errMsg,
            code: 'CONTEXT_TAINTED',
            taintFindings: allFindings,
          }, null, 2));
          return 1;
        }
        const err = new Error(errMsg);
        err.code = 'CONTEXT_TAINTED';
        throw err;
      }

      // 渲染卡片内容
      const cardRel = (args.out
        ? path.relative(target, path.resolve(target, args.out))
        : path.join('workflow', 'handoffs', `${date}-${taskSlug}.md`)).replace(/\\/g, '/');
      const absCard = path.resolve(target, cardRel);

      const displayTitle = planTitle || explicitTask || taskSlug;
      const stage = linkedRun ? `${linkedRun.stage || 'in-flight'}` : 'implementation';
      const cardStatus = openItems.length === 0 && completedItems.length > 0 ? 'completed' : 'ready';

      const cardLines = isEn ? [
        '---',
        'type: handoff',
        `id: ${handoffId}`,
        `task: ${taskSlug}`,
        `plan: ${planRel || 'none'}`,
        `date: ${date}`,
        `from: ${fromRole}`,
        `to: ${toRole}`,
        `status: ${cardStatus}`,
        ...(linkedRun ? [`run: ${linkedRun.runId || linkedRun.id}`] : []),
        '---',
        '',
        `# Task Handoff Card — ${date} ${displayTitle}`,
        '',
        '## 1. Background & Core Objectives',
        `- **Task**: \`${taskSlug}\``,
        `- **Handoff**: \`${fromRole}\` ➔ \`${toRole}\``,
        `- **Associated Plan**: \`${planRel || 'none'}\``,
        `- **Current Stage**: \`${stage}\``,
        `- **Summary**: ${rawSummary}`,
        '',
        '## 2. Touch-Set & Changed Files',
        `- **Modified Files** (${modified.length}):`,
        ...(modified.length > 0 ? modified.map((f) => `  - \`${f}\``) : ['  - (none)']),
        `- **Added Files** (${addedAndUntracked.length}):`,
        ...(addedAndUntracked.length > 0 ? addedAndUntracked.map((f) => `  - \`${f}\``) : ['  - (none)']),
        '',
        '## 3. Key Architectural Decisions & Constraints',
        '- **Zero External Dependencies**: Use native Node.js APIs and approved project libraries.',
        '- **Contract Compatibility**: Maintain backward compatibility for state machine and public commands.',
        ...(assumptions.length > 0 ? assumptions.map((a) => `- **Assumption**: ${a}`) : ['- **Discipline**: Follow minimal diff surgery principles.']),
        '',
        '## 4. Verification Status & Remaining Todos',
        '- **Completed**:',
        ...(completedItems.length > 0 ? completedItems.map((item) => `  - [x] ${item}`) : ['  - (none recorded)']),
        '- **Remaining Checklist**:',
        ...(openItems.length > 0 ? openItems.map((item) => `  - [ ] ${item}`) : ['  - [ ] Continue development and verification']),
        '',
        '## 5. Session Resumption Guide',
        'When opening a fresh session, submit the following prompt to seamlessly resume work:',
        `> Resume task \`${taskSlug}\`. First read handoff card \`${cardRel}\` and associated plan \`${planRel || 'workflow/plans/'}\`. Currently in \`${toRole}\` stage; please continue completing the remaining checklist items and run quality gates.`,
        '',
      ] : [
        '---',
        'type: handoff',
        `id: ${handoffId}`,
        `task: ${taskSlug}`,
        `plan: ${planRel || 'none'}`,
        `date: ${date}`,
        `from: ${fromRole}`,
        `to: ${toRole}`,
        `status: ${cardStatus}`,
        ...(linkedRun ? [`run: ${linkedRun.runId || linkedRun.id}`] : []),
        '---',
        '',
        `# 任务交接卡片 — ${date} ${displayTitle}`,
        '',
        '## 1. 任务背景与核心目标',
        `- **任务代号**: \`${taskSlug}\``,
        `- **交接方向**: \`${fromRole}\` ➔ \`${toRole}\``,
        `- **关联计划**: \`${planRel || 'none'}\``,
        `- **当前阶段**: \`${stage}\``,
        `- **核心摘要**: ${rawSummary}`,
        '',
        '## 2. 代码触碰集与改动面 (Touch-Set)',
        `- **修改文件** (${modified.length} 个):`,
        ...(modified.length > 0 ? modified.map((f) => `  - \`${f}\``) : ['  - （无）']),
        `- **新增文件** (${addedAndUntracked.length} 个):`,
        ...(addedAndUntracked.length > 0 ? addedAndUntracked.map((f) => `  - \`${f}\``) : ['  - （无）']),
        '',
        '## 3. 关键架构决策与约束',
        '- **技术规范**: 零外部依赖，使用 Node.js 原生 API 与已批准依赖。',
        '- **兼容契约**: 保持公共 API、CLI 语法与状态机向后兼容。',
        ...(assumptions.length > 0 ? assumptions.map((a) => `- **约束与假设**: ${a}`) : ['- **约束与假设**: 遵循最小 diff 与单源规范。']),
        '',
        '## 4. 验证状态与遗留待办',
        '- **已完成项**:',
        ...(completedItems.length > 0 ? completedItems.map((item) => `  - [x] ${item}`) : ['  - （无显式标记已完成项）']),
        '- **待完成项 (Checklist)**:',
        ...(openItems.length > 0 ? openItems.map((item) => `  - [ ] ${item}`) : ['  - [ ] 接续完成后续开发与验证']),
        '',
        '## 5. 新会话恢复指引 (Resume Guide)',
        '新会话开启时，向 Agent 发送以下提示词即可一键恢复上下文：',
        `> 继续推进任务 \`${taskSlug}\`。请先阅读交接卡片 \`${cardRel}\` 与关联计划 \`${planRel || 'workflow/plans/'}\`，当前处于 \`${toRole}\` 阶段，请直接接续完成待办列表中的剩余项并执行质量门禁。`,
        '',
      ];

      const cardBody = cardLines.join('\n');

      if (!isDryRun) {
        fs.mkdirSync(path.dirname(absCard), { recursive: true });
        fs.writeFileSync(absCard, cardBody, 'utf8');
      }

      if (isJson) {
        console.log(JSON.stringify({
          ok: true,
          id: handoffId,
          file: cardRel,
          path: cardRel,
          absPath: absCard,
          card: {
            id: handoffId,
            path: cardRel,
            plan: planRel,
            task: taskSlug,
            checklist: {
              total: openItems.length + completedItems.length,
              completed: completedItems.length,
              pending: openItems.length,
            },
            touchSet: changedFiles.map((f) => ({ file: f, modified: modified.includes(f) })),
          },
          task: taskSlug,
          date,
          from: fromRole,
          to: toRole,
          status: cardStatus,
          plan: planRel,
          stage,
          touchSet: {
            total: changedFiles.length,
            modified,
            added: addedAndUntracked,
          },
          checklist: {
            total: openItems.length + completedItems.length,
            completed: completedItems.length,
            pending: openItems.length,
          },
          openItems,
          completedItems,
          assumptions,
          summary: rawSummary,
          warnings: allFindings.filter((f) => f.type === 'SUSPICIOUS_DIRECTIVE').map((f) => f.name),
          dryRun: isDryRun,
        }, null, 2));
        return 0;
      }

      console.log(isEn
        ? '📋 Task Handoff & Session Compression (flow-kit workflow handoff)'
        : '📋 任务交接卡片与上下文收敛（Task Handoff & Session Compression）');
      console.log(`  ${isEn ? 'File' : '卡片文件'}: ${cardRel}${isDryRun ? (isEn ? ' [dry-run]' : ' [仅预览]') : ''}`);
      console.log(`  ${isEn ? 'Task' : '任务代号'}: ${taskSlug} (${isEn ? 'Plan' : '关联计划'}: ${planRel || 'none'})`);
      console.log(`  ${isEn ? 'Handoff' : '交接方向'}: ${fromRole} ➔ ${toRole} [${cardStatus}]`);
      console.log(`  ${isEn ? 'Touch-Set' : '代码触碰'}: ${changedFiles.length} ${isEn ? 'files' : '个文件'} (${isEn ? 'modified' : '修改'}: ${modified.length}, ${isEn ? 'added' : '新增'}: ${addedAndUntracked.length})`);
      console.log(`  ${isEn ? 'Checklist' : '待办事项'}: ${openItems.length} ${isEn ? 'pending' : '项待完成'} (${isEn ? 'completed' : '已完成'}: ${completedItems.length} ${isEn ? 'items' : '项'})`);

      if (allFindings.length > 0) {
        console.log(`\n  ${isEn ? 'Warnings:' : '合规提示：'}`);
        for (const w of allFindings) {
          console.log(`    ⚠️ [${w.type}] ${w.name}`);
        }
      }

      console.log(`\n  ${isEn ? 'Resume Prompt:' : '新会话恢复提示词:'}`);
      console.log(`    > ${isEn ? `Resume task "${taskSlug}". Read handoff card ${cardRel} and continue pending checklist items.` : `继续推进任务 "${taskSlug}"。请先阅读交接卡片 ${cardRel} 并完成待办事项。`}`);

      return 0;
    }

    case 'dag': {
      const action = String(positionalAfterSub[0] || 'status').toLowerCase();
      const dagActionArgs = positionalAfterSub.slice(1);

      // 读取用户提供的流水线定义文件：先按 cwd 解析，miss 再按 target 解析
      const readDagDefinition = (rawFile) => {
        if (!rawFile) {
          const err = new Error(t('workflow.dagRunMissingFile'));
          err.code = 'BAD_ARGS';
          throw err;
        }
        let dagPath = path.resolve(rawFile);
        if (!fs.existsSync(dagPath)) {
          const alt = path.resolve(target, rawFile);
          if (fs.existsSync(alt)) dagPath = alt;
        }
        if (!fs.existsSync(dagPath)) {
          const err = new Error(t('workflow.dagFileNotFound', { file: rawFile }));
          err.code = 'BAD_ARGS';
          throw err;
        }
        let definition;
        try {
          definition = JSON.parse(fs.readFileSync(dagPath, 'utf8'));
        } catch (cause) {
          const err = new Error(t('workflow.dagFileInvalidJson', { file: dagPath, detail: cause.message }));
          err.code = 'INVALID_JSON';
          throw err;
        }
        return definition;
      };

      // 列出 dag-runs 目录下全部快照（损坏文件跳过，按 updatedAt 升序，最新在末尾）
      const listDagRuns = () => {
        const runsDir = path.join(target, DAG_RUNS_DIR_REL);
        let files = [];
        try {
          files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
        } catch {
          return [];
        }
        const runs = [];
        for (const f of files) {
          try {
            const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
            if (data && typeof data === 'object') runs.push(data);
          } catch {
            // ignore corrupt snapshot file
          }
        }
        runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
        return runs;
      };

      const printDagNodeStates = (nodes) => {
        for (const state of Object.values(nodes || {})) {
          console.log(t('workflow.dagNodeLine', { id: state.id, role: state.role, status: state.status }));
        }
      };

      switch (action) {
        case 'graph': {
          const format = String(args.format || 'ascii').toLowerCase();
          if (format !== 'ascii' && format !== 'mermaid') {
            const err = new Error(t('workflow.dagInvalidFormat', { format }));
            err.code = 'BAD_ARGS';
            throw err;
          }
          const dag = parseDag(readDagDefinition(dagActionArgs[0]));
          const graphLabels = isEn ? EN_GRAPH_LABELS : undefined;
          const content = format === 'mermaid'
            ? renderMermaidGraph(dag, graphLabels)
            : renderAsciiGraph(dag, graphLabels);
          if (isJson) {
            console.log(JSON.stringify({ ok: true, format, content }, null, 2));
            return 0;
          }
          console.log(content);
          return 0;
        }

        case 'run': {
          const dag = parseDag(readDagDefinition(dagActionArgs[0]));
          if (flag(args, 'dry-run')) {
            if (isJson) {
              console.log(JSON.stringify({ ok: true, dryRun: true, order: dag.topologicalOrder }, null, 2));
              return 0;
            }
            console.log(t('workflow.dagValidateOk', { name: dag.name }));
            console.log(renderAsciiGraph(dag, isEn ? EN_GRAPH_LABELS : undefined));
            return 0;
          }

          const selfHealEnabled = Boolean(flag(args, 'self-heal') || flag(args, 'heal'));
          const maxHealingDepth = args['max-healing-depth'] ? Number(args['max-healing-depth']) : 1;
          const maxHealingBudget = args['max-healing-budget'] ? Number(args['max-healing-budget']) : 3;
          const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;
          if ((args['max-healing-depth'] && !isPositiveInt(maxHealingDepth))
            || (args['max-healing-budget'] && !isPositiveInt(maxHealingBudget))) {
            const err = new Error(t('workflow.dagBadHealingOption', {
              depth: args['max-healing-depth'] ?? '-',
              budget: args['max-healing-budget'] ?? '-',
            }));
            err.code = 'BAD_ARGS';
            throw err;
          }
          if (args.run) {
            const requestedRunId = String(args.run);
            let snapshotExists = false;
            try {
              readDagRun(target, requestedRunId);
              snapshotExists = true;
            } catch (err) {
              if (err?.code !== 'RUN_NOT_FOUND') throw err;
            }
            if (snapshotExists) {
              const err = new Error(t('workflow.dagRunAlreadyExists', { runId: requestedRunId }));
              err.code = 'BAD_ARGS';
              throw err;
            }
          }

          const isolateEnabled = Boolean(flag(args, 'isolate') || flag(args, 'worktree'));
          const mergeStrategy = args['merge-strategy'] ? String(args['merge-strategy']).toLowerCase() : MERGE_STRATEGY.FAIL_FAST;
          if (isolateEnabled && !Object.values(MERGE_STRATEGY).includes(mergeStrategy)) {
            const err = new Error(t('workflow.worktreeBadStrategy', { strategy: mergeStrategy }));
            err.code = 'BAD_ARGS';
            throw err;
          }
          const keepWorktrees = Boolean(flag(args, 'keep-worktrees'));
          const allowDirty = Boolean(flag(args, 'allow-dirty'));

          const engine = new DagEngine({
            target,
            dag,
            runId: args.run ? String(args.run) : null,
            selfHeal: selfHealEnabled ? {
              enabled: true,
              maxDepth: maxHealingDepth,
              maxBudget: maxHealingBudget,
            } : null,
            isolation: isolateEnabled ? {
              enabled: true,
              strategy: mergeStrategy,
              cleanup: keepWorktrees ? CLEANUP_POLICY.NEVER : CLEANUP_POLICY.ON_SUCCESS,
              allowDirty,
            } : null,
          });
          if (!isJson) {
            console.log(t('workflow.dagRunStarting', { name: dag.name }));
          }
          const result = await engine.run();
          const ok = result.status === RUN_STATUS.COMPLETED;
          if (isJson) {
            console.log(JSON.stringify({ ok, ...result }, null, 2));
            return ok ? 0 : 1;
          }
          printDagNodeStates(result.nodes);
          console.log(t('workflow.dagRunDone'));
          console.log(t('workflow.dagRunFinalStatus', { status: result.status }));
          return ok ? 0 : 1;
        }

        case 'status': {
          const runId = args.run ? String(args.run) : null;
          if (runId) {
            const run = readDagRun(target, runId);
            if (isJson) {
              console.log(JSON.stringify({ ok: true, run }, null, 2));
              return 0;
            }
            console.log(t('workflow.dagBoardTitle', { runId: run.runId || runId }));
            console.log(t('workflow.dagStatusRow', {
              runId: run.runId || runId,
              pipeline: run.pipeline || '-',
              status: run.status || '-',
              updatedAt: run.updatedAt || '-',
            }));
            printDagNodeStates(run.nodes);
            return 0;
          }
          const runs = listDagRuns();
          if (isJson) {
            console.log(JSON.stringify({ ok: true, runs }, null, 2));
            return 0;
          }
          if (runs.length === 0) {
            console.log(t('workflow.dagStatusEmpty', { dir: DAG_RUNS_DIR_REL }));
            return 0;
          }
          console.log(t('workflow.dagStatusListTitle', { count: runs.length }));
          for (const run of runs) {
            console.log(t('workflow.dagStatusRow', {
              runId: run.runId || '-',
              pipeline: run.pipeline || '-',
              status: run.status || '-',
              updatedAt: run.updatedAt || '-',
            }));
          }
          return 0;
        }

        case 'resume': {
          let runId = args.run ? String(args.run) : null;
          if (!runId) {
            const runs = listDagRuns();
            if (runs.length === 0) {
              const err = new Error(t('workflow.dagNoRunsToResume', { dir: DAG_RUNS_DIR_REL }));
              err.code = 'BAD_ARGS';
              throw err;
            }
            runId = String(runs[runs.length - 1].runId || '');
          }
          readDagRun(target, runId);
          const engine = DagEngine.load(target, runId);
          const result = await engine.resume();
          const ok = result.status === RUN_STATUS.COMPLETED;
          if (isJson) {
            console.log(JSON.stringify({ ok, ...result }, null, 2));
            return ok ? 0 : 1;
          }
          printDagNodeStates(result.nodes);
          console.log(t('workflow.dagRunDone'));
          console.log(t('workflow.dagRunFinalStatus', { status: result.status }));
          return ok ? 0 : 1;
        }

        case 'inspect': {
          const runId = dagActionArgs[0] || (args.run ? String(args.run) : null);
          if (!runId) {
            const err = new Error(t('workflow.dagInspectMissingRun'));
            err.code = 'BAD_ARGS';
            throw err;
          }
          const run = readDagRun(target, String(runId));
          const nodeId = args.node ? String(args.node) : null;
          if (nodeId) {
            const node = run.nodes && Object.prototype.hasOwnProperty.call(run.nodes, nodeId)
              ? run.nodes[nodeId]
              : null;
            if (!node) {
              const err = new Error(t('workflow.dagNodeNotFound', { runId, node: nodeId }));
              err.code = 'BAD_ARGS';
              throw err;
            }
            if (isJson) {
              console.log(JSON.stringify({ ok: true, node }, null, 2));
              return 0;
            }
            console.log(t('workflow.dagNodeLine', { id: node.id || nodeId, role: node.role || '-', status: node.status || '-' }));
            return 0;
          }
          if (isJson) {
            console.log(JSON.stringify({ ok: true, run }, null, 2));
            return 0;
          }
          console.log(t('workflow.dagBoardTitle', { runId: run.runId || runId }));
          console.log(t('workflow.dagStatusRow', {
            runId: run.runId || runId,
            pipeline: run.pipeline || '-',
            status: run.status || '-',
            updatedAt: run.updatedAt || '-',
          }));
          printDagNodeStates(run.nodes);
          return 0;
        }

        case 'abort': {
          const runId = args.run ? String(args.run) : null;
          if (!runId) {
            const err = new Error(t('workflow.dagAbortMissingRun'));
            err.code = 'BAD_ARGS';
            throw err;
          }
          const abort = abortDagRun(target, runId, args.reason ? String(args.reason) : undefined);
          if (isJson) {
            console.log(JSON.stringify({ ok: true, abort }, null, 2));
            return 0;
          }
          console.log(t('workflow.dagAbortDone', { runId: abort.runId, status: abort.status }));
          return 0;
        }

        case 'presets': {
          const presets = listDagPresets();
          if (isJson) {
            console.log(JSON.stringify({ ok: true, count: presets.length, presets }, null, 2));
            return 0;
          }
          console.log(t('workflow.dagPresetsTitle', { count: presets.length }));
          for (const p of presets) {
            console.log(t('workflow.dagPresetRow', {
              name: p.name,
              nodes: p.nodesCount,
              concurrency: p.maxConcurrency,
              flags: p.recommendedFlags.join(' ') || '-',
            }));
            console.log(`  ${isEn ? p.descriptionEn : p.descriptionZh}`);
          }
          return 0;
        }

        case 'init': {
          const preset = args.preset ? String(args.preset) : (dagActionArgs[0] ? String(dagActionArgs[0]) : 'feature-delivery');
          const out = args.out ? String(args.out) : null;
          const withContracts = Boolean(flag(args, 'with-contracts'));
          const force = Boolean(flag(args, 'force'));
          const res = scaffoldDagPipeline({
            target,
            preset,
            out,
            withContracts,
            force,
          });
          if (isJson) {
            console.log(JSON.stringify(res, null, 2));
            return 0;
          }
          console.log(t('workflow.dagInitOk', { preset: res.preset, file: res.relativePath }));
          if (res.contractsWritten) {
            console.log(t('workflow.dagInitContractsOk', { file: res.contractsPath }));
          }
          if (res.contractsSkipped) {
            console.log(t('workflow.dagInitContractsSkipped', { file: AGENT_CONTRACTS_REL.replace(/\\/g, '/') }));
          }
          return 0;
        }

        case 'ci-report':
        case 'ci': {
          const runId = args.run ? String(args.run) : (dagActionArgs[0] ? String(dagActionArgs[0]) : null);
          const strict = Boolean(flag(args, 'strict'));
          const markdownMode = Boolean(flag(args, 'markdown'));
          const out = args.out ? String(args.out) : null;

          let report;
          try {
            report = evaluateDagRunForCi(target, { runId, strict });
          } catch (err) {
            if (err?.code !== 'RUN_NOT_FOUND') throw err;
            const localized = new Error(t('workflow.dagRunNotFound', { runId: runId || '-' }));
            localized.code = 'RUN_NOT_FOUND';
            throw localized;
          }
          const markdown = (markdownMode || out) ? formatDagCiMarkdown(report, { lang: effectiveLang }) : null;

          if (out) {
            const outAbs = path.resolve(target, out);
            const relOut = path.relative(target, outAbs);
            if (relOut.startsWith('..') || path.isAbsolute(relOut)) {
              const err = new Error(`Output path '${out}' escapes target workspace`);
              err.code = 'INVALID_PATH';
              throw err;
            }
            fs.mkdirSync(path.dirname(outAbs), { recursive: true });
            fs.writeFileSync(outAbs, markdown + '\n', 'utf8');
            if (!isJson) {
              console.log(t('workflow.dagCiReportSaved', { file: relOut.replace(/\\/g, '/'), verdict: report.verdict }));
            }
          }

          if (isJson) {
            console.log(JSON.stringify({ ...report, ...(markdown ? { markdown } : {}) }, null, 2));
            return report.exitCode;
          }
          if (markdownMode && !out) {
            console.log(markdown);
            return report.exitCode;
          }
          if (!out) {
            console.log(t('workflow.dagCiVerdictLine', {
              verdict: report.verdict,
              runId: report.runId || '-',
            }));
          }
          return report.exitCode;
        }

        default: {
          // 未知的 dag 子动作：输出用法提示并以用法错误码退出
          console.log(getWorkflowHelp('dag', effectiveLang));
          return 2;
        }
      }
    }

    case 'ticket':
    case 'tickets':
    case 'tkt': {
      const action = String(positionalAfterSub[0] || 'list').toLowerCase();
      const ticketActionArgs = positionalAfterSub.slice(1);

      // 列出 dag-runs 目录下全部快照
      const listDagRuns = () => {
        const runsDir = path.join(target, DAG_RUNS_DIR_REL);
        let files = [];
        try {
          files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
        } catch {
          return [];
        }
        const runs = [];
        for (const f of files) {
          try {
            const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
            if (data && typeof data === 'object') runs.push(data);
          } catch {
            // ignore corrupt snapshot file
          }
        }
        runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
        return runs;
      };

      const ticketRouter = new TicketRouter();

      switch (action) {
        case 'list': {
          const runs = listDagRuns();
          let runId = args.run ? String(args.run) : null;
          if (!runId) {
            if (runs.length === 0) {
              if (isJson) {
                console.log(JSON.stringify({ ok: true, tickets: [], runId: null }, null, 2));
                return 0;
              }
              console.log(t('workflow.ticketNoRuns'));
              return 0;
            }
            runId = String(runs[runs.length - 1].runId || '');
          }

          const tickets = ticketRouter.listTicketsForRun(target, runId);
          if (isJson) {
            console.log(JSON.stringify({ ok: true, runId, tickets }, null, 2));
            return 0;
          }
          if (tickets.length === 0) {
            console.log(t('workflow.ticketListEmpty', { runId }));
            return 0;
          }
          console.log(t('workflow.ticketListTitle', { runId, count: tickets.length }));
          console.log(t('workflow.ticketListHeader'));
          for (const tkt of tickets) {
            const metrics = tkt.distilledContext?.budgetMetrics || {};
            const chars = metrics.currentChars ?? '-';
            const limit = metrics.budgetLimit ?? '-';
            let ratio = '-';
            if (metrics.currentChars && metrics.budgetLimit) {
              ratio = `${Math.round((metrics.currentChars / metrics.budgetLimit) * 100)}%`;
            }
            console.log(t('workflow.ticketListRow', {
              ticketId: (tkt.ticketId || '').padEnd(36),
              nodeId: (tkt.nodeId || '-').padEnd(16),
              role: (tkt.role || '-').padEnd(10),
              status: (tkt.status || '-').padEnd(10),
              chars,
              limit,
              ratio,
            }));
          }
          return 0;
        }

        case 'inspect': {
          const ticketId = ticketActionArgs[0] || (args.ticket ? String(args.ticket) : null);
          if (!ticketId) {
            const err = new Error(t('workflow.ticketInspectMissingId'));
            err.code = 'BAD_ARGS';
            throw err;
          }
          let runId = args.run ? String(args.run) : null;
          let ticket = null;

          if (runId) {
            ticket = ticketRouter.loadTicket(target, runId, ticketId);
          } else {
            // 在所有 run 目录中搜索该 ticketId
            const runsDir = path.join(target, DAG_RUNS_DIR_REL);
            if (fs.existsSync(runsDir)) {
              try {
                const subEntries = fs.readdirSync(runsDir, { withFileTypes: true });
                for (const d of subEntries) {
                  if (d.isDirectory()) {
                    const candidate = ticketRouter.loadTicket(target, d.name, ticketId);
                    if (candidate) {
                      ticket = candidate;
                      runId = d.name;
                      break;
                    }
                  }
                }
              } catch {
                // ignore
              }
            }
          }

          if (!ticket) {
            const err = new Error(t('workflow.ticketNotFound', { ticketId }));
            err.code = 'TICKET_NOT_FOUND';
            throw err;
          }

          if (isJson) {
            console.log(JSON.stringify({ ok: true, ticket }, null, 2));
            return 0;
          }

          console.log(isEn ? `🎫 Ticket Details: ${ticket.ticketId}` : `🎫 工单详情: ${ticket.ticketId}`);
          console.log(isEn ? `• Node: ${ticket.nodeId || '-'} (${ticket.role || '-'})` : `• 节点: ${ticket.nodeId || '-'} (${ticket.role || '-'})`);
          console.log(isEn ? `• Status: ${ticket.status || '-'} | Perspective: ${ticket.distilledContext?.perspective || '-'}` : `• 状态: ${ticket.status || '-'} | 视差: ${ticket.distilledContext?.perspective || '-'}`);
          console.log(isEn ? `• Created: ${ticket.createdAt || '-'} | Updated: ${ticket.updatedAt || '-'}` : `• 创建时间: ${ticket.createdAt || '-'} | 更新时间: ${ticket.updatedAt || '-'}`);
          if (ticket.distilledContext?.budgetMetrics) {
            const m = ticket.distilledContext.budgetMetrics;
            console.log(isEn
              ? `• Token Budget: ${m.currentChars} chars / ~${m.estimatedTokens} tokens (limit: ${m.budgetLimit}, truncated: ${m.truncated ? 'yes' : 'no'})`
              : `• Token 预算: ${m.currentChars} 字符 / 约 ${m.estimatedTokens} Tokens (上限: ${m.budgetLimit}, 截断: ${m.truncated ? '是' : '否'})`);
          }
          if (ticket.contracts?.writablePaths?.length) {
            console.log(isEn ? `• Writable Scope: ${ticket.contracts.writablePaths.join(', ')}` : `• 治理写权限: ${ticket.contracts.writablePaths.join(', ')}`);
          }
          if (ticket.deliverables?.artifacts?.length) {
            console.log(isEn
              ? `• Artifacts: ${ticket.deliverables.artifacts.map((a) => (typeof a === 'string' ? a : a.path)).join(', ')}`
              : `• 交付产物: ${ticket.deliverables.artifacts.map((a) => (typeof a === 'string' ? a : a.path)).join(', ')}`);
          }
          if (ticket.rejections?.length) {
            console.log(isEn ? `• Rejections: total ${ticket.rejections.length}` : `• 打回历史: 共 ${ticket.rejections.length} 次`);
            for (const r of ticket.rejections) {
              console.log(isEn
                ? `  - [${r.timestamp}] Rejected by '${r.rejectedBy}': ${(r.defects || []).map((d) => d.message || d).join('; ')}`
                : `  - [${r.timestamp}] 被 '${r.rejectedBy}' 打回: ${(r.defects || []).map((d) => d.message || d).join('; ')}`);
            }
          }
          return 0;
        }

        case 'distill': {
          const nodeId = args.node ? String(args.node) : (ticketActionArgs[0] ? String(ticketActionArgs[0]) : null);
          if (!nodeId) {
            const err = new Error(t('workflow.ticketDistillMissingNode'));
            err.code = 'BAD_ARGS';
            throw err;
          }

          const runs = listDagRuns();
          let runId = args.run ? String(args.run) : null;
          if (!runId) {
            if (runs.length === 0) {
              const err = new Error(t('workflow.ticketNoRuns'));
              err.code = 'RUN_NOT_FOUND';
              throw err;
            }
            runId = String(runs[runs.length - 1].runId || '');
          }

          const run = readDagRun(target, runId);
          const pipelineDef = run.pipelineDefinition || {};
          const nodeDef = (pipelineDef.nodes || []).find((n) => n.id === nodeId) || (run.nodes && run.nodes[nodeId]);
          if (!nodeDef) {
            const err = new Error(t('workflow.dagNodeNotFound', { runId, node: nodeId }));
            err.code = 'BAD_ARGS';
            throw err;
          }

          const role = args.role ? String(args.role) : (nodeDef.role || 'coder');
          const tokenBudget = args.budget ? Number(args.budget) : 8000;
          const router = new TicketRouter({ tokenBudget });

          // 收集上游工单
          const dependsOn = nodeDef.dependsOn || [];
          const allTickets = router.listTicketsForRun(target, runId);
          const upstreamTickets = allTickets.filter((tkt) => dependsOn.includes(tkt.nodeId));

          const assembledTicket = router.assembleTicket({
            runId,
            node: { id: nodeId, role, title: nodeDef.title, dependsOn },
            upstreamTickets,
            contracts: pipelineDef.contracts || {},
            target,
            options: { tokenBudget },
          });

          const distilled = assembledTicket.distilledContext || {};
          const metrics = distilled.budgetMetrics || {};

          if (isJson) {
            console.log(JSON.stringify({
              ok: true,
              nodeId,
              role,
              perspective: distilled.perspective,
              distilledContext: distilled,
              ticket: assembledTicket,
            }, null, 2));
            return 0;
          }

          console.log(t('workflow.ticketDistillPreviewTitle', {
            nodeId,
            role,
            perspective: distilled.perspective || '-',
          }));
          console.log(t('workflow.ticketDistillTokens', {
            chars: metrics.currentChars ?? 0,
            tokens: metrics.estimatedTokens ?? 0,
            limit: metrics.budgetLimit ?? tokenBudget,
            truncated: metrics.truncated ? (isEn ? 'yes' : '是') : (isEn ? 'no' : '否'),
          }));
          console.log('\n--- Distilled Context ---');
          console.log(JSON.stringify(distilled, null, 2));
          return 0;
        }

        default: {
          console.log(getWorkflowHelp('ticket', effectiveLang));
          return 2;
        }
      }
    }


    case 'heal':
    case 'healing': {
      const action = String(positionalAfterSub[0] || 'inspect').toLowerCase();
      const healActionArgs = positionalAfterSub.slice(1);

      const listDagRuns = () => {
        const runsDir = path.join(target, DAG_RUNS_DIR_REL);
        let files = [];
        try {
          files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
        } catch {
          return [];
        }
        const runs = [];
        for (const f of files) {
          try {
            const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
            if (data && typeof data === 'object') runs.push(data);
          } catch {
            // ignore
          }
        }
        runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
        return runs;
      };

      switch (action) {
        case 'inspect': {
          const runs = listDagRuns();
          let runId = args.run ? String(args.run) : null;
          if (!runId) {
            if (runs.length === 0) {
              if (isJson) {
                console.log(JSON.stringify({ ok: true, records: [], runId: null }, null, 2));
                return 0;
              }
              console.log(t('workflow.healNoRuns'));
              return 0;
            }
            runId = String(runs[runs.length - 1].runId || '');
          }

          const records = readSelfHealingRecords(target, runId);
          if (isJson) {
            console.log(JSON.stringify({ ok: true, runId, count: records.length, records }, null, 2));
            return 0;
          }
          if (records.length === 0) {
            console.log(t('workflow.healInspectEmpty', { runId }));
            return 0;
          }

          console.log(t('workflow.healInspectTitle', { runId, count: records.length }));
          for (const rec of records) {
            console.log(t('workflow.healInspectRow', {
              nodeId: rec.targetNodeId || rec.failedNodeId || '-',
              attempt: rec.attempt ?? rec.attemptNumber ?? 1,
              status: rec.status || '-',
              category: rec.category || rec.classification?.category || '-',
              planId: rec.planId || rec.plan?.planId || '-',
              time: rec.createdAt || rec.timestamp || '-',
            }));
          }
          return 0;
        }

        case 'diagnose': {
          const nodeId = args.node ? String(args.node) : (healActionArgs[0] ? String(healActionArgs[0]) : null);
          if (!nodeId) {
            const err = new Error(t('workflow.healMissingNode'));
            err.code = 'BAD_ARGS';
            throw err;
          }

          const runs = listDagRuns();
          let runId = args.run ? String(args.run) : null;
          if (!runId) {
            if (runs.length === 0) {
              const err = new Error(t('workflow.healNoRuns'));
              err.code = 'RUN_NOT_FOUND';
              throw err;
            }
            runId = String(runs[runs.length - 1].runId || '');
          }

          const run = readDagRun(target, runId);
          const node = run.nodes && run.nodes[nodeId];
          if (!node) {
            const err = new Error(t('workflow.healNodeNotFound', { nodeId, runId }));
            err.code = 'BAD_ARGS';
            throw err;
          }

          const errorInfo = {
            error: node.error ? new Error(node.error) : null,
            stdout: node.result?.stdout || '',
            stderr: node.result?.stderr || node.error || '',
            node,
          };

          const classification = FailureClassifier.classify(errorInfo);
          const matchedPrescriptions = classification.isHealable
            ? matchPrescriptionsForFailure(loadPrescriptionStore(target), {
                classification,
                failingFiles: classification.failingFiles || [],
              })
            : [];
          const plan = classification.isHealable
            ? HealingPlanGenerator.generatePlan({
                runId,
                node: { id: nodeId, ...node },
                classification,
                matchedPrescriptions,
              })
            : null;

          if (isJson) {
            console.log(JSON.stringify({
              ok: true,
              runId,
              nodeId,
              classification,
              plan,
            }, null, 2));
            return 0;
          }

          console.log(t('workflow.healDiagnoseTitle', { nodeId, runId }));
          console.log(t('workflow.healDiagnoseCategory', { category: classification.category }));
          console.log(t('workflow.healDiagnoseHealable', { healable: classification.isHealable ? (isEn ? 'Yes' : '是') : (isEn ? 'No' : '否') }));
          console.log(t('workflow.healDiagnoseConfidence', { confidence: Math.round(classification.confidence * 100) }));
          if (classification.signatures?.length) {
            console.log(t('workflow.healDiagnoseSignatures'));
            for (const sig of classification.signatures) {
              console.log(`  • ${typeof sig === 'string' ? sig : (sig.pattern || sig.message || JSON.stringify(sig))}`);
            }
          }
          if (plan) {
            console.log(t('workflow.healPlanRole', { role: plan.prescribedRole || '-' }));
            console.log(t('workflow.healPlanIntent', { intent: plan.remediationIntent || plan.intent || '-' }));
          }
          return 0;
        }

        case 'prescriptions':
        case 'rx': {
          const runId = args.run ? String(args.run) : null;
          const categoryFilter = args.category ? String(args.category).trim().toLowerCase() : null;
          const doSync = Boolean(flag(args, 'sync'));

          let syncResult = null;
          if (doSync) {
            syncResult = syncDagRunsToPrescriptions(target, { runId });
          }

          let prescriptions = loadPrescriptionStore(target);
          if (categoryFilter) {
            prescriptions = prescriptions.filter((rx) => String(rx.category || '').toLowerCase() === categoryFilter);
          }

          const enriched = prescriptions.map((rx) => ({
            ...rx,
            decayedConfidence: calculateDecayedConfidence(rx),
          }));

          if (isJson) {
            console.log(JSON.stringify({
              ok: true,
              count: enriched.length,
              ...(syncResult ? { sync: syncResult } : {}),
              prescriptions: enriched,
            }, null, 2));
            return 0;
          }

          if (syncResult) {
            console.log(t('workflow.healRxSyncDone', {
              synced: syncResult.syncedCount,
              total: syncResult.totalPrescriptions,
            }));
          }

          if (enriched.length === 0) {
            console.log(t('workflow.healRxEmpty'));
            return 0;
          }

          console.log(t('workflow.healRxTitle', { count: enriched.length }));
          for (const rx of enriched) {
            console.log(t('workflow.healRxRow', {
              id: rx.id,
              category: rx.category,
              confidence: rx.confidence,
              decayed: rx.decayedConfidence,
              hits: rx.hitCount || 0,
              success: rx.successCount || 0,
              failure: rx.failureCount || 0,
              fix: rx.actionableFix || rx.rootCause || rx.failurePattern || '-',
            }));
          }
          return 0;
        }

        default: {
          console.log(getWorkflowHelp('heal', effectiveLang));
          return 2;
        }
      }
    }

    case 'worktree':
    case 'worktrees':
    case 'wt': {
      const action = String(positionalAfterSub[0] || 'list').toLowerCase();

      const listDagRuns = () => {
        const runsDir = path.join(target, DAG_RUNS_DIR_REL);
        let files = [];
        try {
          files = fs.readdirSync(runsDir).filter((f) => f.endsWith('.json'));
        } catch {
          return [];
        }
        const runs = [];
        for (const f of files) {
          try {
            const data = JSON.parse(fs.readFileSync(path.join(runsDir, f), 'utf8'));
            if (data && typeof data === 'object') runs.push(data);
          } catch {
            // ignore corrupt snapshot
          }
        }
        runs.sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
        return runs;
      };

      switch (action) {
        case 'list': {
          const runId = args.run ? String(args.run) : null;
          const worktrees = await listManagedWorktrees(target, { runId });
          if (isJson) {
            console.log(JSON.stringify({ ok: true, runId, count: worktrees.length, worktrees }, null, 2));
            return 0;
          }
          if (worktrees.length === 0) {
            console.log(t('workflow.worktreeListEmpty'));
            return 0;
          }
          console.log(t('workflow.worktreeListTitle', { count: worktrees.length }));
          for (const wt of worktrees) {
            console.log(t('workflow.worktreeListRow', {
              runId: wt.runId,
              nodeId: wt.nodeId,
              status: wt.status,
              registered: wt.registeredInGit ? (isEn ? 'yes' : '是') : (isEn ? 'no' : '否'),
              path: wt.relativePath,
            }));
          }
          return 0;
        }

        case 'inspect': {
          const runs = listDagRuns();
          let runId = args.run ? String(args.run) : null;
          if (!runId) {
            if (runs.length === 0) {
              if (isJson) {
                console.log(JSON.stringify({ ok: true, runId: null, worktrees: [], merges: [] }, null, 2));
                return 0;
              }
              console.log(t('workflow.worktreeNoRuns'));
              return 0;
            }
            runId = String(runs[runs.length - 1].runId || '');
          }

          const ledger = readWorktreeRecords(target, runId);
          if (isJson) {
            console.log(JSON.stringify({ ok: true, ...ledger }, null, 2));
            return 0;
          }
          if (ledger.worktrees.length === 0 && ledger.merges.length === 0) {
            console.log(t('workflow.worktreeInspectEmpty', { runId }));
            return 0;
          }
          console.log(t('workflow.worktreeInspectTitle', {
            runId,
            strategy: ledger.strategy || MERGE_STRATEGY.FAIL_FAST,
            baseCommit: ledger.baseCommit ? ledger.baseCommit.slice(0, 8) : '-',
          }));
          for (const m of ledger.merges) {
            console.log(t('workflow.worktreeInspectRow', {
              nodeId: m.nodeId || '-',
              role: m.role || '-',
              outcome: m.outcome || '-',
              filesCount: (m.touchedFiles || []).length,
              autoMerged: (m.autoMergedFiles || []).length,
              conflicts: (m.conflicts || []).length,
            }));
          }
          return 0;
        }

        case 'prune': {
          const runId = args.run ? String(args.run) : null;
          const all = Boolean(flag(args, 'all'));
          const dryRun = Boolean(flag(args, 'dry-run'));
          const res = await pruneManagedWorktrees(target, { runId, all, dryRun });
          if (isJson) {
            console.log(JSON.stringify(res, null, 2));
            return 0;
          }
          if (res.skippedActive.length > 0) {
            console.log(t('workflow.worktreePruneSkippedActive', { count: res.skippedActive.length }));
            for (const c of res.skippedActive) {
              console.log(`  • ${c.runId}/${c.nodeId} (${c.status}) -> ${c.relativePath}`);
            }
          }
          if (res.candidates.length === 0) {
            console.log(t('workflow.worktreePruneEmpty'));
            return 0;
          }
          if (dryRun) {
            console.log(t('workflow.worktreePruneDryRun', { count: res.candidates.length }));
            for (const c of res.candidates) {
              console.log(`  • ${c.runId}/${c.nodeId} (${c.status}) -> ${c.relativePath}`);
            }
            return 0;
          }
          console.log(t('workflow.worktreePruneDone', { count: res.pruned.length }));
          return 0;
        }

        default: {
          console.log(getWorkflowHelp('worktree', effectiveLang));
          return 2;
        }
      }
    }

    default: {
      const err = new Error(t('error.workflowUsage', { subcommand }));
      err.code = 'BAD_ARGS';
      throw err;
    }
  }
}
