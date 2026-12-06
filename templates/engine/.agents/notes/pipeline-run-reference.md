# pipeline-run 命令参考手册

本手册承接 `.agents/commands/pipeline-run.md` 下沉的运行参数、看板快捷键与调试/预算细则。

## 1. 终端产物检视 (`inspect`) 与 TUI 看板 (`dashboard` / `watch`)

- **`inspect [target]`**：格式化预览产物、工单、门禁或风控报告（加 `--json` 输出结构体）：
  - `inspect`：当前核心产物或工单；
  - `inspect intent|spec|plan|api`：指定类型产物；
  - `inspect work-order`（或 `wo`）：当前工单指令与失败日志；
  - `inspect problems` / `inspect risk`：门禁拦截或风控阻断报告；
  - `inspect <path>`：任意相对路径 Markdown 文档。
- **TUI 看板快捷键**：`V` 切换阶段流与产物视图；`W` 直达工单；`P` 直达门禁拦截；视图内 `1-5`/`Tab` 切标签，`▲/▼`/`j/k` 滚动，`Esc`/`B` 返回。

## 2. 单步调试、断点续跑与并行门禁（R3-5）

- **单步调试（`--step`）**：在阶段边界暂停（`PIPELINE-STOP step <runId> <stage>`），`next --step` 继行单步，`next` 全速恢复。
- **单门调试与定向复验**：`flow-kit run pipeline-run.mjs gate <script.mjs> [--run <id>] [--retry <0-5>]`；`verify` 阶段可用 `next --gate <script.mjs>` 与 `--interactive-gate`。
- **断点续跑与重试**：门前落盘 `inFlight`，中断后 `next` 自动重入，或显式 `resume --run <id>`；`docsCommit` 检查同主题提交幂等。`next --retry <0-5>` 仅作用于 verify 门（不跳过 `--files` 核对）。
- **并行门分支**：`next --parallel "check-a.mjs,check-b.mjs"` 让附加门（仅接受门脚本名）与 `verify.mjs` 并发。
- **阶段产物契约**：`.agents/config/pipeline.json` 的 `stageArtifacts`（默认 `spec-confirm`/`plan-confirm`/`verify`/`closeout`）缺失或为空即停 `gate-fail`；可选 `{apiDocs}` 展开为 `api.md` 并全程校验。

## 3. 失败路由、独立 diff 复核与演进联动（R6-1 / R6-2）

- **失败路由与状态**：`onFail` 声明 `{to, retry}`（默认 `verify → fix`，`retry: 3`），`check-pipeline-state.mjs` 静态校验；`retries` / `nextTarget` 记录现场；Smart Fix 自动归因 6 类故障并给建议命令。
- **代码 diff 独立复核（`review → code-review`）**：`review` 阶段签发独立工单，机器写入基准 SHA 与范围 `基准..头`，结论写入 `workflow/tasks/<date>-<topic>/code-review.md`「确认与复核」并受 `stageArtifacts` 强制门控；未通过转 `fix` 后重跑 verify 与复核。
- **语义沙箱（可选）**：plan 路径后加括号 `- src/a.mjs (symbols: x, y; freeze: z; freeze-exports)`，`next --files` 校验（支持 JS/TS/Python/Go）。
- **演进联动**：失败自动匹配 `.agents/notes/prescriptions.json` 处方；verify 可读取 TIA 增量测试建议（advisory），正式验证仍跑全量；L3 背书落 `.agents/endorsements.d/`，架构详见 `.agents/notes/evolution-architecture.md`。

## 4. 跨模型降级与工单上下文预算

- **评审降级**：外部模型受限或配额耗尽时，可在复核节声明 `跨模型降级：<原因>` 或执行 `next --review-downgrade "<原因>"`，记 `review-downgrade` 事件并在看板告警，不阻断流水线。
- **上下文裁剪**：按 `.agents/config/dispatch.json` 的 `workOrderContextBudgetChars`（默认 1200）自动裁剪：`relatedDocs` 去重留 ≤4 条，`kbHits` ≤3 条（单条 ≤120 字），`stderrTail` 折叠首 3 + 尾 5 行（≤400 字），挂载 `budget` 计量数据。
