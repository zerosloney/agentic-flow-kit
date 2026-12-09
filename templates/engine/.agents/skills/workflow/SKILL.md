---
name: workflow
description: 工作流与流水线管理。通过 flow-kit workflow / pipeline 查看状态、单步推进 (step/next)、启动流水线 (start)、安全放弃 (abort)、看门狗熔断 (watchdog)、编排体检 (check)、刷新索引 (build)、看板 (board)、归档 (archive)、任务脚手架 (new)、范围沙箱护栏 (scope)、动态选测 (test-impact) 与任务交接卡片 (handoff)。
---

# workflow — 工作流与流水线状态巡检与编排规范校验

负责目标项目工作流（`workflow/`）与自动化流水线（`.agents/pipelines/`）的状态观测、编排契约体检与任务索引重建。

## 触发条件与场景

- **状态巡检**：用户要求「查看工作流状态」、「当前有什么在途任务」、「pipeline 执行到哪了」、「工作流进度」。
- **编排体检**：用户或智能体在修改、新增流水线脚本后要求「检查工作流」、「校验 pipeline 规范」、「校验编排脚本」。
- **索引重建**：用户或智能体在手工调整、迁移任务文档后要求「刷新工作流索引」、「重建任务投影」、「重新生成 INDEX.md」。

## 核心操作命令

所有命令支持 `flow-kit workflow` 与别名 `flow-kit pipeline`：

### 1. 状态透视 (`flow-kit workflow status`)

```bash
flow-kit workflow status [--target <dir>] [--json]
```

- **数据源**：扫描 `workflow/{intents,specs,plans,incidents}` 中属于活跃枚举（单源 `workflow-enums.txt`）的文档，以及 `.agents/cache/pipeline-runs/*.json` 缓存记录。
- **输出内容**：
  - 活跃文档列表（类型、名称、状态、级别、标题与文件相对路径）。
  - 当前在飞的流水线执行（runId、阶段 stage、停机类型 stopType、是否在飞 inFlight、需求摘要与更新时间）。
  - 历史已归档文档计数与执行历史数。

### 2. 规范与闭包校验 (`flow-kit workflow check`)

```bash
flow-kit workflow check [--target <dir>] [--strict] [--json]
```

- **检查范围**：
  1. **编排脚本规范**：扫描 `.agents/pipelines/*.md`，验证 frontmatter 字段（name、stage、triggers、approval_required、next）、阶段合法性与阶段内指令可达性。
  2. **状态机闭包契约**：验证流水线有明确终止态与异常分支，不存在死循环、悬挂跳转或计划外未定义阶段。
<!-- flow-kit:if pack=audit -->
  3. **INDEX 一致性**：校验 `workflow/INDEX.md` 与磁盘实际活跃文档是否严格一致、无状态漂移。
<!-- flow-kit:endif -->
- **选项**：`--strict` 在发现告警（如 advisory W1-W4）时直接判红退出（exit 1），适合 CI 门禁集成；`--json` 输出结构化机器判读结果。

### 3. 索引与任务投影构建 (`flow-kit workflow build`)

```bash
flow-kit workflow build [--target <dir>] [--dry-run] [--json]
```

<!-- flow-kit:if pack=audit -->
- **执行动作**：重新聚合 `workflow/` 各类型文档、确认分片（`.agents/confirmations.d/`）与任务状态，更新 `workflow/INDEX.md` 的活跃层索引与看板任务投影。
<!-- flow-kit:endif -->
- **选项**：`--dry-run` 仅在内存中比对并打印差异，不写盘；`--json` 输出构建统计。

### 4. 实时看板服务 (`flow-kit workflow board`)

```bash
flow-kit workflow board [--port <n>] [--no-open] [--json]
```

<!-- flow-kit:if pack=evolution -->
- **执行动作**：探活或启动本地只读实时任务看板服务（HTTP + SSE），加载 `.agents/board/index.html`。
<!-- flow-kit:endif -->
- **特性**：若服务已在运行且代码未变更则直接复用；若代码更新则自动平滑重启；若端口冲突则安全探活并顺延重试。
- **选项**：`--port <n>` 指定端口（缺省 8933）；`--no-open` 启动后不自动唤起系统浏览器；`--json` 输出运行状态与服务 URL / PID。

### 5. 终态文档批量归档 (`flow-kit workflow archive`)

```bash
flow-kit workflow archive [--window <days>] [--execute] [--json]
```

- **执行动作**：扫描 `workflow/{intents,specs,plans,incidents}` 中已处于终态（done/closed/superseded/cancelled）的文档，按族（同名跨类型关联产物）迁移至 `workflow/archive/<归档月>/<类型>/`。incident 的 `fixed` 是“修复已落地、待关单验证”的活跃中间态，不在归档候选内。
- **安全保障**：缺省仅预览待归档候选名单与族谱（dry-run）；仅在显式传入 `--execute` 时才调用 `git mv` 实施落盘归档。
- **选项**：`--window <days>` 设置归档时间窗口（天数，缺省 21 天，防止提前移走近期仍在关单对账的产物）；`--execute` 执行物理归档；`--json` 输出待归档或已归档的候选族清单。

### 6. 任务创建脚手架 (`flow-kit workflow new`)

```bash
flow-kit workflow new --topic <kebab-case> [--level <L0|L1|L2|L3>] [--type <plan|intent|spec|incident>] [--module <name>] [--lite] [--dry-run] [--force] [--json]
```

- **别名**：`flow-kit workflow init-task`、`flow-kit workflow create`。
- **执行动作**：自动化生成符合受限 frontmatter 规范的 Markdown 任务文档草稿（落盘至 `workflow/{plans,intents,specs,incidents}/YYYY-MM-DD-<topic>.md`）。
- **规则与自动化保障**：
  1. **严格英文连字符命名**：`--topic` 强制小写字母数字与中划线（kebab-case，如 `user-avatar-upload`），从源头杜绝中文文件名与特殊字符。
  2. **定级驱动路由**：L0/L1 缺省创建 plan（单入口模式，支持 `--lite` 3 节精简版）；L2/L3 缺省创建 intent（双入口启动，后续补同名 spec 与 plan）。亦可通过 `--type` 显式指定文档类型。
  3. **模块自动识别**：自动读取 `.agents/config/workflow-modules.txt`；缺省填入主导模块，避免手工遗漏或命名漂移。
  4. **防冲撞保护**：同名同日期文件已存在时默认拒绝覆写，需显式传入 `--force`。
- **选项**：`--dry-run` 预览生成路径、frontmatter 与正文结构；`--json` 输出包含路径与元数据的结构化结果。

### 7. 流水线步进、起止与看门狗守卫 (`flow-kit pipeline step / start / abort / watchdog`)

```bash
# 1. 需求启动：创建流水线 Run 并启动状态机
flow-kit pipeline start "<需求原文>" [--hint <提示>] [--step] [--force-queue]

# 2. 单步推进 / 断点续跑：推进至下一阶段边界或携带参数恢复
flow-kit pipeline step [--run <id>] [--triage <工单>] [--delegated <原话>] [--files <文件>] [--parallel <列表>] [--retry <上限>] [--gate <门脚本>]
# 别名：
flow-kit pipeline next ...

# 3. 任务放弃：将活跃任务转为放弃态并归档文档
flow-kit pipeline abort --run <id> [--to superseded|cancelled] [--delegated <原话>]

# 4. 看门狗巡检与熔断：检测死循环、心跳超时、全局停机信号或紧急熔断
flow-kit pipeline watchdog [--strict] [--circuit-break <runId>] [--reason <原因>] [--json]
```

- **执行动作与守卫机制**：
  1. **安全单步断点（`step` / `next`）**：推进流水线状态机，在每阶段边界主动停机等待审查确认，避免 AI 失控狂奔。支持通过 `--delegated` 注入用户确认原话满足确认门；支持 `--gate` 定向重跑失败门禁。
  2. **任务安全放弃（`abort`）**：当需求变更或方向偏差时，通过 `abort` 安全终止 Run，将关联已批准文档置为放弃态（`superseded`/`cancelled`），并自动同步索引。
  3. **健康巡检与死循环拦截（`watchdog`）**：主动扫描所有活跃 Run，识别门禁连续报错死循环震荡、心跳无响应超时（15 分钟）以及全局停机信号（`.agents/stop.signal`）。
  4. **紧急熔断（`watchdog --circuit-break <runId>`）**：对陷入不可恢复死循环的异常 Run 执行立即原子熔断与状态置废，确保系统安全。

### 8. 改动范围与语义沙箱护栏 (`flow-kit workflow scope` / `diff-scope`)

```bash
# 自动定位活跃 Plan（仅 draft / approved，状态取自 workflow-enums 单源）
flow-kit workflow scope [--base <sha>] [--staged] [--strict] [--json]

# 显式指定 Plan 路径
flow-kit workflow scope workflow/plans/YYYY-MM-DD-my-task.md [--strict] [--json]

# 流水线别名
flow-kit pipeline diff-scope ...
```

- **执行动作与核对机制**：
  1. **改动面声明对账**：解析指定或活跃 Plan 文档中的 `改动面` / `任务拆解` / `Scope` / `Changes` 章节，提取声明的文件白名单及路径模式。
  2. **Diff 范围审计**：扫描当前工作区暂存区或自 `--base` 基线的 git diff 文件列表，识别未在 Plan 中声明的越界文件（Out of Scope）。
  3. **语义沙箱分析**：当 Plan 声明函数/导出符号级沙箱规则时，自动执行 AST 静态分析，拦截未授权公共 API / 符号签名修改。
  4. **爆炸半径评级**：综合越界文件、沙箱违规与改动文件总数，计算爆炸半径风险等级（`LOW` / `MEDIUM` / `HIGH` / `CRITICAL`）。
- **选项**：`--base <sha>` 指定比对基线；`--staged` 仅核对暂存区；`--strict` 发现越界或沙箱违规时直接退出 1（适合 CI 门禁或 Step 推进前拦截）；`--json` 输出结构化审计结果。

### 9. 测试影响建议（advisory）(`flow-kit workflow test-impact` / `impact-tests` / `test-target`)

```bash
# 基于 Git 差异或活跃 Plan 生成测试影响建议
flow-kit workflow test-impact [--base <sha>] [--staged] [--strict] [--run] [--json]

# 显式指定改动文件清单
flow-kit workflow test-impact --files "src/core/parser.js,src/index.js" [--run] [--json]

# 显式指定 Plan 路径提前预测测试集
flow-kit workflow test-impact --plan workflow/plans/YYYY-MM-DD-my-task.md [--run] [--json]

# 流水线别名
flow-kit pipeline impact-tests ...
flow-kit pipeline test-target ...
```

- **定位**：TIA 当前只提供影响面与本地试跑建议，**CI 与正式验证仍运行全量测试**。静态拓扑尚未达到可靠选测门槛，不得用增量结果替代全量门禁。
- **分析机制**：
  1. **输入源解析**：支持显式文件、Plan 声明范围、Git Diff，并在工作区干净时自动定位活跃 Plan。
  2. **依赖图谱追溯**：基于 AST 与正则静态分析，跨 JS/TS/Go/Python 追溯直接与间接影响链，输出建议测试集。
  3. **安全兜底**：触碰核心基础设施、未映射文件或无法解析引用时，建议回退全量。
  4. **本地试跑**：`--run` 可执行建议测试集，但结果仅作本地反馈，不作为 CI 阻断依据。
- **选项**：`--files <a,b>` 显式指定改动文件；`--plan <path>` 指定计划；`--base <sha>` 指定 Git 基线；`--staged` 仅查暂存区；`--run` 本地执行建议测试；`--strict` 在触发安全兜底或未知依赖告警时判 1；`--json` 输出结构化建议与拓扑数据。

### 10. 上下文收敛与任务交接卡片 (`flow-kit workflow handoff` / `card` / `sheet`)

```bash
# 自动基于当前活跃 Plan 与 Git 变动生成任务交接卡片
flow-kit workflow handoff [--summary "<摘要>"] [--assumptions "<假设>"] [--todos "<待办>"] [--strict] [--json]

# 指定目标 Plan 与输出路径（支持 dry-run 预览）
flow-kit workflow handoff --plan workflow/plans/YYYY-MM-DD-my-task.md --out workflow/handoffs/custom-card.md --dry-run

# 查看历史交接卡片列表或内容
flow-kit workflow handoff list
flow-kit workflow handoff show [id-or-path]

# 流水线别名
flow-kit pipeline handoff ...
flow-kit pipeline card ...
flow-kit pipeline sheet ...
```

- **执行动作与收敛机制**：
  1. **状态与范围萃取**：自动关联在途活跃 Plan（或 `--plan`），提取背景目标、未完成 Checklist（待办）、已完成项，并整合 Git 状态获取变动文件清单（Touch-Set）。
  2. **信息安全污点扫描**：在生成交接卡片前，对摘要、假设、待办及卡片全文运行敏感词与指令注入扫描（Secret Leaks、Injection Directives）；在 `--strict` 模式下一旦检测到风险直接阻断退出（exit 1，`CONTEXT_TAINTED`）。
  3. **结构化交接卡片落盘**：在 `workflow/handoffs/` 生成携带严谨 YAML frontmatter 的标准化 Markdown 卡片（包含任务背景、核心约束、已完成/待办事项、变动文件清单与**下任会话恢复启动指令**）。
  4. **零上下文损耗衔接**：新 Agent 读入交接卡片即可获得精准上下文，无需重新扫描全量代码库或猜测未竟事项。
- **选项**：`--plan <path>` 指定计划路径；`--run <id>` 关联 Pipeline Run；`--from <role>` / `--to <role>` 记录交接角色；`--summary` / `--assumptions` / `--todos` 显式注入关键上下文；`--strict` 污点阻断（exit 1）；`--dry-run` 仅终端预览不落盘；`--json` 输出结构化卡片元数据。

## 协同机制与工作流联动

1. **与 `workflow-closeout` 联动**：
   - 关单前：先跑 `flow-kit workflow check` 确保同族文档（intents/specs/plans/incidents）规范闭合。
   - 关单后：通过 `flow-kit workflow build` 刷新索引，验证终态已按规范归档移出活跃层。
2. **与自动化执行器 `pipeline-run` 联动**：
   - 驱动前后随时通过 `flow-kit workflow status` 观测当前状态机断点与停机原因（如 `PIPELINE-STOP await-confirm`）。
3. **与会话恢复 `session-resume` 联动**：
   - 新会话或会话恢复第一步，优先执行 `flow-kit workflow status` 快速建立全景上下文，避免重复立档或误改在途任务。
4. **与范围护栏与沙箱 `workflow scope` 联动**：
   - 在流水线单步推进（step/next）或关单闭环前，运行 `flow-kit workflow scope --strict` 确保实际代码改动严格在 Plan 允许的白名单与符号沙箱之内。
5. **与测试影响建议 `workflow test-impact` 联动**：
   - 编码与提交前：可运行 `flow-kit workflow test-impact --run` 获取局部测试建议，缩短本地反馈周期。
   - CI 与正式验证：仍运行全量测试；TIA 只作 advisory，不得替代全量门禁。
6. **与会话压缩与任务交接卡片 `workflow handoff` 联动**：
   - 长会话收敛与换班交接前：运行 `flow-kit workflow handoff --strict` 提取在途 Plan 进度与 Git 变动，生成零污染的任务交接卡片。
   - 新会话启动或跨 Agent 协作：通过 `flow-kit workflow handoff list` 和 `flow-kit workflow handoff show` 快速定位并继承上一阶段状态，结合卡片底部的唤醒指令秒级恢复任务上下文。
