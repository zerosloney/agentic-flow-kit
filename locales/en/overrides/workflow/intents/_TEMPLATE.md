---
状态: draft
级别: L1
日期: YYYY-MM-DD
模块: <one of the vocabulary entries; see .agents/config/workflow-modules.txt>
备注: <optional note or external ticket URL (Jira / GitHub Issue)>
---
# INTENT — <topic>
<!-- Copy this template to YYYY-MM-DD-<topic>.md; pairs with the same-named file under plans/. -->

## 背景与问题
<Why do this; link external Jira / GitHub Issue / ticket instead of duplicating specs>

## 目标
- <Verifiable goal>

## 非目标（微改动可删本节）
- <Explicitly out of scope>

## 约束（微改动可删本节）
- <What to reuse; what must stay untouched>

## 影响面
- 模块：<one of the vocabulary entries; see .agents/config/workflow-modules.txt>
- 数据库：none / <table name> (schema or runtime structure changes → L3)
- 前端页面：<route or component; delete if none>

## 触达红线（对照 AGENTS.md，仅勾选实际触及项）
- [ ] Cross-caller contract changes (shared contracts / interface signatures / existing parameter semantics / global cross-cutting policy) → level at least L2
- [ ] schema / migration SQL / DI chain → level L3
- [ ] <Project-owned red lines from root AGENTS.md / `.agents/hooks/architecture-redlines.json`; delete if none>

> Touching any red line makes it L2 / L3. Draft and confirm `../specs/YYYY-MM-DD-<topic>.md` before drafting a plan.

## 验收标准（可测试）
<!-- Assign stable IDs A1..An; check off with evidence before closeout: `- [x] <criterion>（证据：<commit SHA / test name>）`. -->
- [ ] A1 <Testable acceptance criterion>
