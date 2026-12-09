---
description: L2/L3 阶段流(四并一):Plan 立 intent → Design 起 spec → Build 起 plan + 实现代码 → Test 静态门 + UI 实测 + 复核 + 关单;L1 走 new-task.md 快速道
stage:
  - Plan
  - Design
  - Build
  - Test
triggers:
  - "起个 intent"
  - "立 intent"
  - "起个 spec"
  - "接着起 spec"
  - "intent 看过了"
  - "spec 走一下"
  - "起个 plan"
  - "spec 没问题"
  - "开始写吧"
  - "动手吧"
  - "计划可以了"
  - "跑下 verify"
  - "改完了"
  - "跑下 verify 看看"
  - "验证一下"
delegation:
  - role: independent-reviewer
    instructions: .agents/roles/independent-reviewer.md
    when: L2 / L3 spec 草稿完成且用户确认前(Design §3);L2 或 L3 改动完成且 diff 已固定(Test §4)
    required: true
    attach:
      - 同名 spec 的验收判据
      - 固定 git range：git rev-parse <基准> 可解析，且 git diff <基准>...<HEAD> 非空
      - 级别为 L2 或 L3
      - 新会话，不与实现同上下文
      - 结论首行 reviewed by <模型名>
      - 落盘行按 .agents/roles/independent-reviewer.md 由主智能体写入文档「确认与复核」
      - 不改任何仓库文件
  - role: ui-verifier
    instructions: .agents/roles/ui-verifier.md
    when: 涉及 UI 改动且静态门已通过
    required: true
    fallback: main
  - role: test-designer
    instructions: .agents/roles/test-designer.md
    when: L2/L3 plan 起草后、用户确认前(Build §1);advisory——跳过须在 plan「验证方式/验证计划」节记一行自做理由
    required: false
    fallback: main
    attach:
      - 同名 intent/spec/plan 三件 + 触达面清单（模块/接口/数据流）
      - 产物 = 用例清单 + 覆盖缺口声明；结论落 plan「验证方式/验证计划」节，由主智能体回填
  - role: implementer
    instructions: .agents/roles/implementer.md
    when: plan 与改动文件清单均已确认,且工作包边界满足角色契约
    required: false
    fallback: main
approval_required: true
next: 章序 Plan → Design → Build → Test;Test 后 L2/L3 合入（PR 审查合并）→ .agents/commands/deploy.md;L1 → .agents/commands/new-task.md §L1 快速道
---

L1 任务直接在 `.agents/commands/new-task.md` §L1 快速道完成；本文四章（Plan → Design → Build → Test）仅服务 L2/L3 阶段流。

# Plan · L2/L3 立 intent

先按 `.agents/commands/new-task.md` §1c 装载 Plan 阶段技能；级别已在前一步确定，本章不再重新定级。

## 1. 准入与检索
1. **捷径与重入检查**：查 `workflow/intents/` 是否已有同名在途档；终态按 `next` 跳，在途则对照 `git status` 续作。
2. **同类检索**：`flow-kit run kb-search.mjs "<关键词>" --scope workflow --type intents,plans,specs`，命中同类先读既有结论。

## 2. 起草 intent
1. **生成草稿**：`flow-kit run fill-intent.mjs --module <模块> --level <L2|L3> --topic <主题> --output workflow/intents/<date>-<主题>.md --notes "<备注>"`
2. **填实**：背景与问题（可外链 Jira/Issue） / 目标 / 非目标 / 约束 / 影响面 / 触达红线 / 编号验收标准（`A1..An`）。

## 3. 确认与落态
1. **HALT**：输出草稿全文等待用户确认。
2. **状态迁移**：`flow-kit run confirm-doc.mjs <intent> --delegated "<用户原话>"` 推进 `draft → approved` 并单独提交 `docs(workflow)`。
3. **辅助工具**：需求拷问用 `grilling`。

# Design · 起 spec

先装载 `new-task.md` §1c Design 阶段技能。

## 1. 准入与级别专项
- **L1 禁入**：遇到 L1 退回 `.agents/commands/new-task.md` §L1 快速道。
<!-- flow-kit:if tier=standard,enterprise -->
- **L2 专项**：涉公共契约变动装载 `.agents/skills/api-contract-guard/SKILL.md`。
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=standard,enterprise -->
- **L3 专项**：涉 Schema/迁移变动装载 `.agents/skills/db-migration-guard/SKILL.md`。
<!-- flow-kit:endif -->

## 2. 起草 spec
**必读输入**：存在时读取根 `AGENTS.md` 与触及子目录 `AGENTS.md`。
<!-- flow-kit:if pack=wiki -->
**补充输入（wiki 包）**：如有 `wiki/INDEX.md` 则检索相关主题。
<!-- flow-kit:endif -->
1. **先查后建**：同功能已有 spec 时原地修订，不重复新建。
2. **生成草稿**：`flow-kit run fill-spec.mjs --level <L2|L3> --topic <主题> --output workflow/specs/<date>-<主题>.md`。
3. **填实核心节**：功能行为 / 数据流 / 系统改动清单 / 约束遵守映射 / 验收判据（关联 `A1..An`）/ 风险评估。
4. **歧义扫描**：填写「歧义清单」6 维（状态与边界 / 数据口径 / 失败路径 / 契约对称 / 存量数据 / 验收可测性）；可实验验证项先自测，`待澄清` 归零方可确认。
5. **前提质询**：填写「前提质询」表列出关键立论前提与反问（无解读风险写「无关键前提」+ 理由）。
6. **方案比选**：多方案分叉难以推理裁决时，可开 2 路只读子代理并行对比方案。

## 3. 独立复核与确认
1. **独立复核（L2/L3 强制）**：委派 `.agents/roles/independent-reviewer.md` 复核 spec，未过则回 §2 修订。
2. **HALT 确认**：输出 spec 全文并确认「歧义清单」与「前提质询」完备后，运行 `confirm-doc.mjs` 推进 `approved` 并提交 `docs(workflow)`。

# Build · 起 plan + 写代码

先装载 `new-task.md` §1c Build 阶段技能。

## 1. 起草与确认 plan
1. **生成与填实**：运行 `fill-plan.mjs` 或复制 `workflow/plans/_TEMPLATE.md`，填写改动方案、任务拆解（含 `文件` / `判据` / `切片` / `依赖` / `风险` / `留痕`）、执行顺序与验证计划。
2. **测试面先行（advisory）**：确认前可委派 `.agents/roles/test-designer.md` 补全用例清单（跳过须在验证节记一行理由）。
3. **HALT 确认**：输出 plan 全文，经 `confirm-doc.mjs` 推进 `approved` 并单独 `docs(workflow)` 提交。

## 2. 列改动清单与全景核对
1. **检索历史坑点**：`flow-kit run kb-search.mjs --scope workflow --module <token> "<关键词>"`。
<!-- flow-kit:if pack=evolution -->
2. **全景预览（启用 evolution 包时）**：按 `.agents/skills/dev-tour/SKILL.md` 运行 `gen-dev-tour.mjs --strict` 与 `auto-tour.mjs` 核对改动面。
<!-- flow-kit:endif -->
3. **HALT 确认**：确认最终改动文件清单并回填 plan 落盘。

## 3. 实现与自验
1. **会话重入**：对照 plan 勾选态与 `git status` / `git diff` 对齐进度。
2. **推进实现**：按依赖 frontier 推进，每完成一项立即勾选并回填留痕；边界清晰时委派 `.agents/roles/implementer.md`。**切片预算（advisory）**：单个任务默认 ≤5 个产品面文件、diff ≤400 行，超限拆分子任务或于「风险」说明。
<!-- flow-kit:if tier=standard,enterprise -->
3. **规范与变更管控**：遵循 `.agents/skills/tdd-cycle/SKILL.md`、`.agents/skills/api-contract-guard/SKILL.md` 与 `.agents/skills/db-migration-guard/SKILL.md`；偏离 plan（改公共接口 / 动未列文件 / 引新依赖）须先 HALT 确认。
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
3. **规范与变更管控**：遵循 `.agents/skills/tdd-cycle/SKILL.md`；偏离 plan（改公共接口 / 动未列文件 / 引新依赖）须先 HALT 确认。
<!-- flow-kit:endif -->
4. **范围与脚本化改写**：运行 `flow-kit run check-scope.mjs workflow/plans/{name}.md --strict` 对账改动范围；改 workflow 文档用 `flow-kit run rewrite-file.mjs`。

# Test · 静态门 + 实测 + 关单

先装载 `new-task.md` §1c Test 阶段技能。

## 1. 静态门 (Static Gates)
1. **执行门禁**：`flow-kit run verify.mjs`（构建与测试单源在 `.agents/hooks/commit-check.config.json`；跨面或发版前加 `--full`）。
2. **故障处置**：失败立即 HALT 回 Build 修复；排障可用 `diagnose-and-heal` 或 `diagnosing-bugs`。首跑红、隔离重跑转绿不算通过，需按 flaky 处理。
3. **行为评测**：改动 `.agents/skills|commands|roles` 或模型配置时运行 `flow-kit run agent-eval.mjs check`。修复类任务开工前 `fix-task.mjs start`、关单后 `stop`。
<!-- flow-kit:if pack=evolution -->
   - 无凭证时按 `.agents/skills/eval/SKILL.md` 补跑。
<!-- flow-kit:endif -->

## 2. 切库冒烟与 UI 实测
- **数据库冒烟**：改了数据库连接或新增目标库时校验 Schema 与接口探活（环境配置见 `.agents/notes/runtime-env.md`）。
- **UI 实测**：涉及前端改动且静态门通过后，执行 `.agents/skills/verify-ui/SKILL.md`。

## 3. 独立复核 (L2/L3 强制)
- 委派 `.agents/roles/independent-reviewer.md` 对固定 git range 做只读复核，未通过回 Build 修复并重跑验证。

## 4. 确认后关单 (Closure)
1. 按 `.agents/skills/workflow-closeout/SKILL.md` 执行关单对账。
2. 逐条勾验 `intent` 验收标准并回填证据，`intent` 与同名 `plan` 置 `done`；修复类 `incident` 走 `open → fixed → closed`。
<!-- flow-kit:if pack=audit -->
3. 如启用审计台账，记录 `workflow/delegations.md` 与 `workflow/papercuts.md` 后运行 `flow-kit run agg-delegations.mjs --write`。
<!-- flow-kit:endif -->
4. L2/L3 合入后如需上线清单，继续 `.agents/commands/deploy.md`。

## 🚫 禁止项
| 操作 | 机器行为 | 例外 |
|---|---|---|
| 直改 frontmatter | 状态迁移失效 | 必须通过 `confirm-doc` |
| 带着「待澄清」或空前提确认 | `confirm-doc` 拒绝 | 补齐依据并清零待澄清 |
| 缺证据勾选验收 | `check-loop` 拦截 | 必须附具体测试/命令/证据路径 |
