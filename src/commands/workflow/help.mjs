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

  if (sub === 'compile') {
    return isEn
      ? `Usage: flow-kit workflow compile <workflow.json> --host <zcode|claude|dsh> [options]

Compile host-neutral Workflow IR into a native dynamic-workflow script.

Options:
  --host <name>   Target host with a native workflow compiler (required)
  --out <path>    Output path (default: <host-dir>/workflows/<name>.<ext>)
  --report <path> Write the compile report as JSON
  --all-hosts     Include every native compiler host in the capability matrix
  --force         Overwrite an existing generated script
  --dry-run       Validate and render without writing
  --json          Output structured JSON (includes content on dry-run)
  --target <dir>  Target project root (default: current directory)
  -h, --help      Show help for compile subcommand`
      : `用法：flow-kit workflow compile <workflow.json> --host <zcode|claude|dsh> [选项]

将宿主无关 Workflow IR 编译为原生动态工作流脚本。

选项：
  --host <名称>   具有原生工作流编译器的目标宿主（必填）
  --out <路径>    输出路径（缺省：<host-dir>/workflows/<name>.<ext>）
  --report <路径> 将编译报告写入 JSON
  --all-hosts     能力矩阵包含所有原生编译宿主
  --force         覆盖已生成的脚本
  --dry-run       仅校验和预览，不写盘
  --json          输出结构化 JSON（dry-run 时包含脚本内容）
  --target <目录> 目标项目根目录（缺省为当前目录）
  -h, --help      显示 compile 子命令帮助`;
  }

  if (sub === 'approvals') {
    return isEn
      ? `Usage: flow-kit workflow approvals <list|show|approve|reject> [options]

Cross-run approval workbench for DAG human-approval nodes.

Sub-actions:
  list                         List pending approvals across runs
  show --run <id> --node <id>   Show an approval packet
  approve --run <id> --node <id> [--approver <name>] [--comment <text>] [--resume]
  reject --run <id> --node <id> [--approver <name>] [--comment <text>]

Options:
  --run <id>       DAG run id
  --node <id>      Approval node id
  --approver <name> Explicit approver
  --comment <text> Decision comment
  --resume         Resume downstream execution after approval
  --executor <spec> Executor used when resuming
  --json           Output structured JSON
  --target <dir>   Target project root (default: current directory)
  -h, --help       Show help for approvals subcommand`
      : `用法：flow-kit workflow approvals <list|show|approve|reject> [选项]

跨运行的 DAG 人工审批工作台。

子动作：
  list                         列出所有运行的待审批节点
  show --run <id> --node <id>   查看审批包
  approve --run <id> --node <id> [--approver <名称>] [--comment <说明>] [--resume]
  reject --run <id> --node <id> [--approver <名称>] [--comment <说明>]

选项：
  --run <id>       DAG 运行 ID
  --node <id>      审批节点 ID
  --approver <名称> 显式审批人
  --comment <说明>  审批意见
  --resume         批准后继续执行下游
  --executor <spec> 恢复时使用的执行器
  --json           输出结构化 JSON
  --target <目录>  目标项目根目录（缺省为当前目录）
  -h, --help       显示 approvals 子命令帮助`;
  }

  if (sub === 'schedule') {
    return isEn
      ? `Usage: flow-kit workflow schedule <pipeline.json> [options]

Estimate node cost, latency and critical path, and recommend model tiers under a scheduling objective.

Options:
  --objective <cost|latency|balanced>  Scheduling objective (default: balanced)
  --out <path>                        Write the schedule report as JSON
  --json                              Output the report as JSON
  --target <dir>                      Target project root (default: current directory)
  -h, --help                          Show help for schedule subcommand`
      : `用法：flow-kit workflow schedule <pipeline.json> [选项]

估算节点成本、时延和关键路径，并按调度目标推荐模型档位。

选项：
  --objective <cost|latency|balanced>  调度目标（缺省：balanced）
  --out <路径>                        将调度报告写入 JSON
  --json                              以 JSON 输出报告
  --target <目录>                     目标项目根目录（缺省为当前目录）
  -h, --help                          显示 schedule 子命令帮助`;
  }

  if (sub === 'verify-plan') {
    return isEn
      ? `Usage: flow-kit workflow verify-plan [options]

Build a risk-aware verification plan from changed files, test impact, package scripts and review requirements.

Options:
  --base <ref>     Compare <ref>...HEAD
  --staged         Use staged changes only
  --files <list>   Explicit comma-separated changed files
  --level <L0-L3>  Override detected risk level
  --fallback <cmd> Override full-test fallback command
  --out <path>     Write the plan as JSON
  --json           Output the plan as JSON
  --target <dir>   Target project root (default: current directory)
  -h, --help       Show help for verify-plan subcommand`
      : `用法：flow-kit workflow verify-plan [选项]

根据改动文件、测试影响、包脚本和复核要求生成风险感知验证计划。

选项：
  --base <ref>     比较 <ref>...HEAD
  --staged         仅使用暂存区改动
  --files <列表>   显式指定逗号分隔的改动文件
  --level <L0-L3>  覆盖自动风险等级
  --fallback <命令> 覆盖全量测试回退命令
  --out <路径>     将计划写入 JSON
  --json           以 JSON 输出计划
  --target <目录>  目标项目根目录（缺省为当前目录）
  -h, --help       显示 verify-plan 子命令帮助`;
  }

  if (sub === 'bridge') {
    return isEn
      ? `Usage: flow-kit workflow bridge import <snapshot.json> --host <claude|zcode|dsh> [options]

Import a host-native workflow run snapshot into the canonical journal. Host-specific fields are normalized; repeated imports are idempotent.

Options:
  --host <name>   Source host (required)
  --run <id>      Override the canonical workflow run id
  --json          Output the canonical run as JSON
  --target <dir>  Target project root (default: current directory)
  -h, --help      Show help for bridge subcommand`
      : `用法：flow-kit workflow bridge import <snapshot.json> --host <claude|zcode|dsh> [选项]

将宿主原生工作流运行快照导入统一台账。宿主字段会被归一化，重复导入幂等。

选项：
  --host <名称>   来源宿主（必填）
  --run <id>      覆盖统一工作流运行 ID
  --json          以 JSON 输出统一运行记录
  --target <目录> 目标项目根目录（缺省为当前目录）
  -h, --help      显示 bridge 子命令帮助`;
  }

  if (sub === 'conformance') {
    return isEn
      ? `Usage: flow-kit workflow conformance <workflow.json> [options]

Compile Workflow IR for native hosts and execute the generated scripts against a deterministic fake runtime to compare semantic traces.

Options:
  --hosts <list>     Comma-separated hosts (default: claude,zcode,dsh)
  --fixtures <file>  JSON fixture for fake agent outputs, changed files and command results
  --out <path>       Write the full conformance report as JSON
  --json             Output the full report as JSON
  --target <dir>     Target project root (default: current directory)
  -h, --help         Show help for conformance subcommand`
      : `用法：flow-kit workflow conformance <workflow.json> [选项]

将 Workflow IR 编译到原生宿主，并用确定性假运行时执行生成脚本，对比语义 trace。

选项：
  --hosts <列表>    逗号分隔的宿主（缺省：claude,zcode,dsh）
  --fixtures <文件> 假 Agent 输出、改动文件和命令结果的 JSON fixture
  --out <路径>      将完整一致性报告写入 JSON
  --json            以 JSON 输出完整报告
  --target <目录>   目标项目根目录（缺省为当前目录）
  -h, --help        显示 conformance 子命令帮助`;
  }

  if (sub === 'journal') {
    return isEn
      ? `Usage: flow-kit workflow journal <list|status|events|verify|replay|record|artifact|evidence|sync-dag> [options]

Canonical journal for native and portable workflow runs.

Sub-actions:
  list                     List recent workflow runs
  status --run <id>        Show one workflow run
  events --run <id>        Show the append-only hash-chained event log
  verify --run <id>        Verify event sequence and hashes
  replay --run <id>        Replay the event log into a projection
  record                   Record a host-native run (--host --native-run --workflow)
  artifact --run <id> --path <path>
                           Attach an artifact to a run
  evidence --run <id> --node <id> [--path <path>] [--command <cmd>] [--exit-code <n>]
                           Attach hash-bound evidence to a node
  sync-dag --run <id>      Import a portable DAG snapshot into the journal

Options:
  --run <id>       Workflow or DAG run id
  --host <name>    Host name for record/sync-dag
  --native-run <id> Host-native run id
  --workflow <name> Workflow name
  --backend <name> Journal backend (default: native-record)
  --script <path>  Generated native script path
  --ir <path>      Workflow IR path
  --state <state>  Recorded run state (default: RUNNING)
  --path <path>    Artifact path
  --type <type>    Artifact type (default: file)
  --node <id>      Evidence node id
  --command <cmd>  Evidence command
  --exit-code <n>  Evidence command exit code
  --producer <id>  Evidence producer
  --json           Output structured JSON
  --target <dir>   Target project root (default: current directory)
  -h, --help       Show help for journal subcommand`
      : `用法：flow-kit workflow journal <list|status|events|verify|replay|record|artifact|evidence|sync-dag> [选项]

原生与便携工作流运行的统一台账。

子动作：
  list                     列出最近的工作流运行
  status --run <id>        查看一个工作流运行
  events --run <id>        查看追加式哈希链事件日志
  verify --run <id>        校验事件序号与哈希链
  replay --run <id>        重放事件日志生成投影
  record                   登记宿主原生运行（--host --native-run --workflow）
  artifact --run <id> --path <路径>
                           为运行登记产物
  evidence --run <id> --node <id> [--path <路径>] [--command <命令>] [--exit-code <n>]
                           为节点登记哈希绑定证据
  sync-dag --run <id>      将便携 DAG 快照导入统一台账

选项：
  --run <id>       工作流或 DAG 运行 ID
  --host <名称>    record/sync-dag 的宿主名
  --native-run <id> 宿主原生运行 ID
  --workflow <名称> 工作流名称
  --backend <名称>  台账后端（缺省：native-record）
  --script <路径>   生成的原生脚本路径
  --ir <路径>       Workflow IR 路径
  --state <状态>    登记的运行状态（缺省：RUNNING）
  --path <路径>     产物路径
  --type <类型>     产物类型（缺省：file）
  --node <id>       证据节点 ID
  --command <命令>  证据命令
  --exit-code <n>   证据命令退出码
  --producer <id>   证据生产者
  --json           输出结构化 JSON
  --target <目录>  目标项目根目录（缺省为当前目录）
  -h, --help       显示 journal 子命令帮助`;
  }

  if (sub === 'dag') {
    return isEn
      ? `Usage: flow-kit workflow dag <run|status|resume|approve|reject|graph|inspect|abort|presets|init|ci-report> [options]
  flow-kit pipeline dag <run|status|resume|approve|reject|graph|inspect|abort|presets|init|ci-report> [options]

Declarative multi-agent DAG pipeline engine: parse pipeline definitions, execute nodes with bounded concurrency, pause at human-approval gates, resume interrupted runs, scaffold presets, and generate CI gate reports.

Sub-actions:
  run <pipeline.json>       Parse and execute a DAG pipeline (--dry-run validates topology only)
  status [--run <id>]       List all DAG runs, or show the status board for one run (default)
  resume [--run <id>]       Resume a run from its on-disk snapshot (supports --approve / --reject)
  approve [--run <id>]      Approve a pending human-approval node and resume downstream execution
  reject [--run <id>]       Reject a pending human-approval node and transition run to REJECTED
  graph <pipeline.json>     Render the pipeline topology graph (--format ascii|mermaid)
  inspect <id>              Show snapshot details for a run (--node <nid> for a single node)
  abort --run <id>          Terminate a DAG run (--reason <r> records why)
  presets                   List built-in declarative DAG pipeline preset templates
  init [--preset <name>]    Scaffold a standard DAG pipeline definition (--with-contracts, --out, --force)
  ci-report [--run <id>]    Evaluate a DAG run for CI gate verdict (--strict, --markdown, --out)

Options:
  --run <id>        Target run ID (used by status/resume/approve/reject/abort/run/ci-report)
  --node <nid>      Target node ID (used by inspect/approve/reject/resume)
  --approve         Approve pending human-approval node on resume
  --reject          Reject pending human-approval node on resume
  --approver <name> Approver identity recorded in approval audit ledger
  --comment <text>  Approval or rejection comment recorded in audit ledger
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
  --executor <spec>       External agent executor or multi-family routing: claude | codex | gemini | auto | claude=claude,openai=codex,gemini=gemini | cmd:<command> (used by run/resume/approve)
  --isolate               Run concurrent nodes in isolated git worktrees with merge arbitration (alias: --worktree)
  --merge-strategy <mode> Merge conflict strategy: fail-fast (default), ours, theirs, resolver
  --budget-tokens <n>     Override run-level maxTokens budget cap (used by run/resume/approve)
  --budget-cost <usd>     Override run-level maxCostUsd budget cap (used by run/resume/approve)
  --budget-ms <ms>        Override run-level maxDurationMs budget cap (used by run/resume/approve)
  --keep-worktrees        Retain all node worktrees after run for inspection
  --allow-dirty           Allow starting isolated run on a dirty workspace (branches from HEAD)
  --target <dir>    Target project root (default: current directory)
  --json            Output result as JSON
  -h, --help        Show help for dag subcommand

Examples:
  flow-kit workflow dag presets
  flow-kit workflow dag init --preset parallel-refactor --with-contracts
  flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json
  flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json --executor claude --self-heal
  flow-kit workflow dag run pipeline.json --dry-run
  flow-kit workflow dag status
  flow-kit workflow dag ci-report --strict --markdown --out dag-summary.md
  flow-kit workflow dag resume --run dag-1730-abc123
  flow-kit workflow dag graph pipeline.json --format mermaid
  flow-kit workflow dag inspect dag-1730-abc123
  flow-kit pipeline dag abort --run dag-1730-abc123 --reason "requirement changed"`
      : `用法：flow-kit workflow dag <run|status|resume|approve|reject|graph|inspect|abort|presets|init|ci-report> [选项]
  flow-kit pipeline dag <run|status|resume|approve|reject|graph|inspect|abort|presets|init|ci-report> [选项]

声明式多智能体 DAG 流水线引擎：解析流水线定义、按并发上限调度节点执行、人工审批门挂起/放行、断点续跑、预置模板脚手架与 CI 门禁桥接报告。

子动作：
  run <pipeline.json>       解析并执行 DAG 流水线（--dry-run 仅校验拓扑不执行）
  status [--run <id>]       列出全部 DAG 运行，或查看指定 Run 状态看板（缺省）
  resume [--run <id>]       从磁盘快照断点续跑指定 Run（支持 --approve / --reject）
  approve [--run <id>]      批准处于等待审批状态的节点并续跑下游
  reject [--run <id>]       驳回处于等待审批状态的节点并将流水线置为 REJECTED
  graph <pipeline.json>     渲染流水线拓扑图（--format ascii|mermaid）
  inspect <id>              查看指定 Run 快照详情（--node <nid> 查看单节点）
  abort --run <id>          终止指定 DAG 运行（--reason <r> 记录原因）
  presets                   列出内置多智能体 DAG 流水线预置模板
  init [--preset <name>]    脚手架生成标准 DAG 流水线定义（--with-contracts、--out、--force）
  ci-report [--run <id>]    评估 DAG 运行产出 CI 门禁裁决（--strict、--markdown、--out）

选项：
  --run <id>        目标 Run ID（status/resume/approve/reject/abort/run/ci-report 使用）
  --node <nid>      目标节点 ID（inspect/approve/reject/resume 使用）
  --approve         续跑时批准待审批节点
  --reject          续跑时驳回待审批节点
  --approver <name> 审批人身份标识（写入审批台账）
  --comment <text>  批准或驳回意见（写入审批台账）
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
  --executor <spec>       子智能体外部执行器或跨模型族路由表：claude | codex | gemini | auto | claude=claude,openai=codex,gemini=gemini | cmd:<command>（run/resume/approve 使用）
  --isolate               启用节点级 Git worktree 并发沙箱隔离与合并仲裁（别名：--worktree）
  --merge-strategy <策略> 并发文件合并冲突仲裁策略：fail-fast（缺省）、ours、theirs、resolver
  --budget-tokens <n>     覆盖 Run 级最大 Token 硬预算上限（run/resume/approve 使用）
  --budget-cost <usd>     覆盖 Run 级最大费用（美元）硬预算上限（run/resume/approve 使用）
  --budget-ms <ms>        覆盖 Run 级最大耗时（毫秒）硬预算上限（run/resume/approve 使用）
  --keep-worktrees        运行结束后保留全部节点 worktree 目录供事后排查
  --allow-dirty           允许在存在未提交改动的主工作区上基于 HEAD 启动隔离运行
  --target <dir>    目标项目根目录（缺省为当前目录）
  --json            以 JSON 格式输出结果
  -h, --help        显示 dag 子命令帮助

示例：
  flow-kit workflow dag presets
  flow-kit workflow dag init --preset parallel-refactor --with-contracts
  flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json
  flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json --executor claude --self-heal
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


  if (sub === 'import' || sub === 'ingest') {
    return isEn
      ? `Usage: flow-kit workflow import <file.md|issue.json> [--topic <kebab-case>] [--level <L0|L1|L2|L3>] [--type <plan|intent>] [--module <name>] [--format <auto|markdown|json>] [--target <dir>] [--dry-run] [--force] [--json]

Import an upstream Markdown PRD, GitHub Issue JSON, or Azure DevOps Work Item JSON into a standardized workflow intent/plan draft.

Options:
  <file>            Source Markdown PRD or Issue/WorkItem JSON path (required)
  --topic <name>    Override generated English kebab-case topic
  --level <level>   Override risk level (L0, L1, L2, L3)
  --type <type>     Override document type (plan or intent)
  --module <name>   Override target module name
  --format <fmt>    Source parser format: auto (default), markdown, json
  --target <dir>    Target project root (default: current directory)
  --dry-run         Preview generated document without writing to disk
  --force           Overwrite existing document if present
  --json            Output result as structured JSON
  -h, --help        Show help for import subcommand`
      : `用法：flow-kit workflow import <file.md|issue.json> [--topic <kebab-case>] [--level <L0|L1|L2|L3>] [--type <plan|intent>] [--module <name>] [--format <auto|markdown|json>] [--target <dir>] [--dry-run] [--force] [--json]

从上游 Markdown PRD、GitHub Issue JSON 或 Azure DevOps Work Item JSON 解析需求并生成标准化 workflow intent/plan 草稿。

选项：
  <file>            上游需求文件或 Issue JSON 路径（必填）
  --topic <name>    覆盖自动生成的英文 kebab-case 主题名
  --level <level>   覆盖风险级别（L0、L1、L2、L3）
  --type <type>     覆盖文档类型（plan 或 intent）
  --module <name>   覆盖所属模块名
  --format <fmt>    输入格式：auto（缺省）、markdown、json
  --target <dir>    目标项目根目录（缺省为当前目录）
  --dry-run         仅预览生成结果，不写盘
  --force           若目标文件已存在则覆盖
  --json            以结构化 JSON 格式输出结果
  -h, --help        显示 import 子命令帮助`;
  }

  return isEn
    ? `Usage:
  flow-kit workflow <check|build|status|board|archive|new|import|compile|journal|conformance|bridge|verify-plan|schedule|approvals|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [options]
  flow-kit pipeline <check|build|status|board|archive|new|import|compile|journal|conformance|bridge|verify-plan|schedule|approvals|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [options]

Subcommands:
  check        Verify orchestration specs, state machine closure, and index consistency (default)
  build        Generate or update workflow/INDEX.md active layers and task projections
  status       Display active workflow documents, task projections, and pipeline run status
  board        Launch or connect to the workflow live visual dashboard (web board)
  archive      Batch archive closed workflow document families into archive directories
  new          Scaffold a new workflow task document with automated frontmatter (alias: init-task, create)
  import       Import Markdown PRD, GitHub Issue, or Azure DevOps Work Item JSON into intent/plan (alias: ingest)
  compile      Compile host-neutral Workflow IR into a native dynamic-workflow script
  journal      Canonical journal for native and portable workflow runs (list/status/events/verify/replay)
  conformance  Compile Workflow IR and execute native scripts against a deterministic runtime to compare semantic traces
  bridge       Import host-native workflow run snapshots into the canonical journal (idempotent)
  verify-plan  Build a risk-aware verification plan from changed files, test impact, and review requirements
  schedule     Estimate node cost, latency and critical path, and recommend model tiers
  approvals    Cross-run approval workbench for DAG human-approval nodes (list/show/approve/reject)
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
  flow-kit workflow <check|build|status|board|archive|new|import|compile|journal|conformance|bridge|verify-plan|schedule|approvals|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [选项]
  flow-kit pipeline <check|build|status|board|archive|new|import|compile|journal|conformance|bridge|verify-plan|schedule|approvals|step|next|start|abort|watchdog|scope|diff-scope|test-impact|impact-tests|handoff|dag|ticket|heal|worktree> [选项]

子命令：
  check        校验编排脚本规范、状态机闭包契约与索引一致性（缺省）
  build        生成或刷新 workflow/INDEX.md 活跃层索引与任务投影
  status       查看当前活跃文档、任务投影与流水线执行状态
  board        启动或接入本地可视化工作流看板（Web 只读面板）
  archive      按同名家族批量归档已关单终态文档至 workflow/archive/
  new          脚手架创建标准化 workflow 任务文档（别名：init-task、create）
  import       从 Markdown PRD / GitHub Issue / Azure DevOps JSON 导入生成 intent/plan（别名：ingest）
  compile      将宿主无关 Workflow IR 编译为原生动态工作流脚本
  journal      原生与可移植工作流运行的统一台账（list/status/events/verify/replay）
  conformance  编译 Workflow IR 并用确定性运行时执行原生脚本，对比语义 trace
  bridge       将宿主原生工作流运行快照导入统一台账（重复导入幂等）
  verify-plan  根据改动文件、测试影响和复核要求生成风险感知验证计划
  schedule     估算节点成本、时延和关键路径，并按调度目标推荐模型档位
  approvals    跨运行 DAG 人工审批工作台（list/show/approve/reject）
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
