---
状态: draft
级别: L1
日期: YYYY-MM-DD
模块: <词表之一，见 .agents/config/workflow-modules.txt>
备注: <可选：附注或外部工单链接（如 Jira/Issue URL）>
---
# INTENT — <主题>
<!-- 复制本模板为 YYYY-MM-DD-<主题>.md 后填写；与 plans/ 下同名文件配对。 -->

## 背景与问题
<为什么做；可附外部需求工单 / Issue 链接，避免重复抄写>

## 目标
- <可验证的目标>

## 非目标（微改动可删本节）
- <明确不做的，防止范围蔓延>

## 约束（微改动可删本节）
- <复用什么、不许动什么>

## 影响面
- 模块：<词表之一，见 .agents/config/workflow-modules.txt>
- 数据库：无 / <表名>（涉及 schema / 运行时结构变更 → L3）
- 前端页面：<路由或组件，无则删本行>

## 触达红线（对照 AGENTS.md，仅勾选实际触及项）
- [ ] 跨调用方契约变更（共享契约 / 接口签名 / 既有参数语义 / 全局横切口径）→ 级别至少 L2
- [ ] schema / 迁移 SQL / DI 链 → 级别 L3
- [ ] <项目自有红线见根 AGENTS.md 或 `.agents/hooks/architecture-redlines.json`，无则删本行>

> 触及任一红线即为 L2 / L3，须先起草并确认同名 `../specs/YYYY-MM-DD-<主题>.md`，再起草 plan。

## 验收标准（可测试）
<!-- 每条使用稳定编号 A1..An；关单前逐条勾选并附证据 `- [x] <判据>（证据：<commit SHA / 测试名>）`。 -->
- [ ] A1 <可测试的验收判据>
