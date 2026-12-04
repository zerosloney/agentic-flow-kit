---
description: 多智能体 DAG 并发编排、Worktree 隔离、工单蒸馏、自愈飞轮与 CI 桥接
stage: multi-agent-dag
triggers: ["跑 DAG 流水线", "初始化多智能体编排", "查看工单/自愈/Worktree 账本"]
approval_required: false
---

# DAG Run · 多智能体声明式流水线

> **原则回执**：引用 `.agents/config/principles.md` 短名时，须写明「改变了哪个具体决定」；未改变决策的引用视为无效口号。

## 1. 预置模板与执行
```bash
flow-kit workflow dag presets
flow-kit workflow dag init --preset feature-delivery --with-contracts
flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json --isolate --self-heal
```
- 内置 6 套模板：`feature-delivery`、`parallel-refactor`、`security-audit`、`bugfix-self-heal`、`approved-delivery`、`smart-delivery`；实时观测走 `flow-kit workflow board`（`#view-dag`）。

## 2. Worktree 并发沙箱与三方合并仲裁
- `--isolate` 在独立 detached Git Worktree 执行写节点，先过写边界审计再合入主工作区（越界零污染）。
- 重叠文件走 `git merge-file` 两阶段原子合并；行冲突默认 `fail-fast` 不写冲突标记并保留现场。台账：`flow-kit workflow worktree list|inspect|prune`。

## 3. 角色视差蒸馏
- 上游工单按目标角色视差与 Token 预算裁剪，禁止全量日志透传。巡检：`flow-kit workflow ticket list|inspect|distill --node <id>`。

## 4. 异构双审与只读双门
- `.agents/config/agent-contracts.json` 默认启用 `enforceHeterogeneousReview` 禁止同族模型自审；只读角色受 `agent-gateway`、`pre-write-check` 与 `pre-shell-check` 双门硬拦截。

## 5. 自主自愈与跨运行处方飞轮
- `--self-heal` 受单节点深度、全局预算与签名哈希振荡守卫约束；`TRANSIENT_OR_ENVIRONMENT` 不写入 `.agents/notes/prescriptions.json`。
- 成败反馈写回 `.agents/notes/prescriptions.json`（成功 `+0.1`，失败 `-0.2`，14 天衰减），直连 `flow-kit optimize-skill --extract`。命令：`flow-kit workflow heal diagnose|inspect|prescriptions --sync`。

## 6. CI 门禁桥接
- `flow-kit workflow dag ci-report --strict --markdown --out dag-summary.md`；有 DAG 记录时 `flow-kit gate --markdown` 自动附带摘要。
