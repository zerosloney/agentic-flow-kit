---
状态: draft
级别: L1
日期: <YYYY-MM-DD creation date>
模块: <one of the vocabulary entries; see .agents/config/workflow-modules.txt>
---
# PLAN — <same topic as the entry document>
<!-- Entry for L1; L2/L3 requires a confirmed ../specs/ spec first. Insert [NEEDS CLARIFICATION]: <question> for unresolved ambiguities and clear before approval. -->

对应入口：L1 = this plan (for fixes, also keep ../incidents/YYYY-MM-DD-<topic>.md). L2/L3 = ../intents/YYYY-MM-DD-<topic>.md
对应 spec：../specs/YYYY-MM-DD-<topic>.md (L2/L3 only)

## 改动面（L1 主节；L2/L3 可作汇总或删本节）
- <file/component>: <what to change and exact acceptance detail>

## 任务拆解（L2/L3 必填；L1 单任务微改动可删本节）
<!-- Check off each item when done and backfill the trace; slice budget rules live in .agents/commands/stages.md Build §3 -->
- [ ] 1. <Task>
   - 文件：<files this step will change; at least one per step; pure verification steps write "验证步骤：无代码文件">
   - 判据：<what counts as done; preferably corresponds to one test or a reproducible operation>
   - 切片：<end-to-end demonstrable behavior, e.g. "after creating a supplier, the row appears in the list">; touched: <N files / M lines>
   - 依赖：none (can start immediately) / blocked by task <N>
   - 风险：low / medium / high (<reason>)
   - 留痕：(backfill commit SHA / test name / measured output when checking off)
- [ ] 2. <Task>
   - 文件：…
   - 判据：…
   - 切片：…; touched: …
   - 依赖：…
   - 风险：…
   - 留痕：…

## 执行顺序（L2/L3 必填；L1 单文件微改动可删本节）
<1 → 2 → 3; or "see the task-breakdown dependency rows; frontier = tasks with no unresolved blockers">

## 验证方式
- Build & Test: <project build and automated test commands>
- UI: <browser/interaction verification steps if UI is touched>
- L2/L3 additional: <contract reconciliation / backup & rollback plan (delete if none)>

## 确认与复核
- Confirmation result: approved (YYYY-MM-DD confirmed); done (YYYY-MM-DD closeout)
- Confirmation-gate record: full plan draft reviewed + change list confirmed
