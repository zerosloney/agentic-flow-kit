---
description: pipeline-run 自动化驱动入口——单命令驱动四阶段逻辑视图与内部状态机（工单协议+机器门+原话代录）；与手动阶段路由二选一，禁混用
stage: entry
triggers:
  - "pipeline-run"
  - "跑执行器"
  - "全自动跑"
approval_required: true
fallback: 主智能体亲自做 AI 槽位（工单由主智能体完成，不依赖子智能体）
next: 按 run 停机点循环推进至 done
---

# pipeline-run · 全自动闭环执行器入口

阶段机已对齐 commands 手册。与手动阶段路由二选一，禁混用。

> **实战已验证（2026-11-18）**：首个端到端真实 run 验证通过（22 门 / 3 确认 / 3 提交，台账配对成立）。启用前建议跑 `flow-kit run check-pipeline-state.mjs` 静态闭包检查。
> **冷启动自愈**：全新装户与零提交基线已通过安装清单与运行态白名单实现自适应放行，首跑不再误报「偏离即停」。

> **分工**：确定性部分由 `pipeline-run.mjs` 状态机驱动（fill-* $\rightarrow$ confirm-doc $\rightarrow$ verify.mjs $\rightarrow$ git，退出码全记录）；AI 槽位按工单协议执行；人件门到点即停、原话代录；宿主禁自行改状态。
> **产物目录**：pipeline 产物收进 `workflow/tasks/<date>-<topic>/`（`intent.md`/`incident.md`/`spec.md`/`plan.md`/`code-review.md`），与手动路径（`intents/`、`plans/`、`specs/`）隔离——手动扫描器不扫 `tasks/`，两类文档互不干扰。
> **fix 工单**：动手前 `flow-kit run fix-task.mjs start`，签收后 `stop`——窗口内既有测试只读。

## 1. 驱动协议 (Protocol)

**Input**: 需求原文
**Process**:
1. **启动**: `flow-kit run pipeline-run.mjs start "<需求原文>"` (可预判加 `--hint "kind=… level=… module=…"`)
2. **循环读停机点**: stdout 末行机器标记 `PIPELINE-STOP <type> …` $\rightarrow$ 按 type 分流:

| 停机类型 | 动作 | 回跑命令 |
|---|---|---|
| `work-order <runId> <工单id>` | 读工单全文 $\rightarrow$ **按单干活** (见下表) | `next` (implement/fix 须 `--files "a,b"`) |
| `await-confirm <runId> <doc>` | **人件门**: 转述要点索确认 $\rightarrow$ 用户放行后 | `next --delegated "<用户原话>"` (逐字原话) |
| `gate-fail <runId> <stage>` | 读 problems 原因 $\rightarrow$ 修复后原路重跑 | `next` (禁绕门/禁 `--no-verify`) |
| `step <runId> <stage>` | **单步调试暂停**: 转换边界已就绪 $\rightarrow$ 复核后推进 | `next [--step]` (带 `--step` 继行单步，否则全速) |
| `done <runId>` | 汇报总结 (阶段条/门数/提交链) | 流程结束 |
| `aborted <runId>` | 汇报放弃态与留档位置 | 流程结束 |

> CI 红与 PR 冲突不新增停机类型：一律走既有 `gate-fail` / `await-confirm` 停机；`tfs-pr checks` 只是只读定位手段，不参与门禁；禁自动合并、禁自动 force push。

### 工单类型执行矩阵

| 工单类型 | 执行要求 | 进入即装载（联动，见 new-task §1c） |
|---|---|---|
| **triage** | 回填 `next --triage "kind=… level=… module=… topic=<英文kebab>"`。闭集词命中则级别写到该档。不足即停。 | 不装技能。 |
| **draft** | 起草指定文档 | 按 `new-task.md` §1c：intent→Plan，spec→Design，plan→Build。 |
| **implement / fix** | 只改 plan「改动方案」内的路径。`--files` 与 git status 一致。计划外路径停 `await-confirm`。禁止自行放行。 | 装载同 `new-task.md` §1c：implement→Build，fix→Maintain。 |
| **review / closeout** | 按单产出并写入指定位 (review-only 汇报后 `--done` 收尾) | 装载同 `new-task.md` §1c：review→Review，closeout→Test。 |

<!-- flow-kit:if pack=evolution -->
> `draft` 工单：`wayfinder` 仅用于跨会话未决面。
<!-- flow-kit:endif -->

3. **放弃**: 用户明确不做 $\rightarrow$ `abort --run <id> --to superseded|cancelled --delegated "<原话>"` (approved 文档逐份走 confirm-doc --to)
4. **观测与检视** (可选): `status [--run <id>] [--json]` / `watch` (`dashboard`) TUI / `inspect [target]`；**并行写同一页**须先 `flow-kit run path-lease.mjs acquire --path <page> --owner <arm>` 后 `release`。

### 进阶协议与参考手册（详见 `.agents/notes/pipeline-run-reference.md`）

- **单步调试 / 断点续跑 / 重试 / 并行分支（R3-5）**：支持 `next --step`、`gate <script.mjs>`、`next --gate <script.mjs>`、`next --retry <0-5>`、`next --parallel "a,b"`、`resume --run <id>`（**续跑幂等**：HEAD 同主题提交不重复）与 `stageArtifacts`（`.agents/config/pipeline.json`）强制门控。
- **失败路由与独立 diff 复核（R6-1 / R6-2）**：`onFail`（默认 `verify → fix`, `retry: 3`）+ Smart Fix 六类归因；`review` 阶段独立审校代码 diff 并绑定范围，产物落 `code-review.md`「确认与复核」；支持 JS/TS/Python/Go 语义沙箱 `(symbols/freeze/freeze-exports)`。
- **演进协同与自适应预算**：失败联动 `.agents/notes/prescriptions.json` 处方与增量测试（见 `.agents/notes/evolution-architecture.md`）；支持 `next --review-downgrade "<原因>"`；异构开关（`reviewPolicy.enforceHeterogeneous`）、队列熔断（`queuePolicy.enforceQueueBrake`）单源在 `.agents/config/dispatch.json`（详见 `.agents/notes/project-configs.md`），L3 恒需跨会话双审；上下文按 `workOrderContextBudgetChars`（默认 1200）裁剪。

## 🚫 硬纪律 (违反即协议破坏)

| 操作 | 后果 / 机器行为 | 例外 |
|---|---|---|
| 直改 workflow 状态 | → 绕过唯一迁移入口（confirm-doc） | 宿主永不直改 frontmatter |
| 编造/复用原话 | → 台账 `confirmations.jsonl` 对质暴露 | `--delegated` 必须是当次对话原话 |
| 带病推进 | 失败次数达 `onFail` 预算（verify 默认 3 次）停机交人工 | verify 非绿不关单 |
| 写 run 文件 | → 与机器事实冲突 | 宿主只读不写 |
| 自动放行人件门 | `await-confirm` 须转述要点、拿到用户放行原话后才 `next --delegated` | 自动触发仅指阶段衔接与技能装载 (new-task §1c 联动协议)，任何人件门永不自动越过 |
