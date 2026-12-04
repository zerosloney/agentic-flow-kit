---
description: 动态工作流入口：把需求编译为宿主原生工作流；不支持的原生语义回退便携 DAG
stage: entry
triggers:
  - "wf-dynamic"
  - "动态工作流"
  - "dynamic workflow"
approval_required: true
---

# Dynamic Workflow · 动态工作流入口

> 本命令与 `pipeline-run` 二选一，禁混用。确定性状态、确认门、证据链仍由 flow-kit 负责；原生工作流只承担编排与子智能体执行。

## 1. 输入

- 若参数是 `.json` 文件路径，直接作为 Workflow IR。
- 否则根据需求创建 `.agents/pipelines/<topic>.json`，严格遵循 `.agents/config/workflow.schema.json`。

## 2. 编译与能力检查

```bash
flow-kit workflow compile .agents/pipelines/<topic>.json --host claude --dry-run
```

- 编译成功：展示脚本路径、节点数、并发与能力特性，等待用户确认。
- `WORKFLOW_CAPABILITY_MISMATCH`：不要删改 IR 绕过；改用便携引擎：

```bash
flow-kit workflow dag run .agents/pipelines/<topic>.json --dry-run
flow-kit workflow dag run .agents/pipelines/<topic>.json --executor claude --isolate --self-heal
```

## 3. 运行

- 用户确认后，使用当前宿主的原生工作流入口运行生成脚本。
- Claude Code 从 `.claude/workflows/<name>.js` 启动动态工作流。
- 运行中只做观测，不手改宿主状态；需要停止或恢复时使用宿主原生能力。
- 产物、节点结果与运行摘要落 canonical journal；原生 run id 记录到 journal。

## 4. 禁止项

- 禁止把任意模型生成 JS 直接当工作流执行；只能执行由 IR 编译出的脚本。
- 禁止用原生工作流绕过人工审批、写集、预算、密钥与运行时防御。
- 禁止在同一任务中同时运行原生工作流和便携 DAG。
