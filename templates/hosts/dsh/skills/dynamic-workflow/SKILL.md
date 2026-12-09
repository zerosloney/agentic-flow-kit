---
name: dynamic-workflow
description: DeepSeek Harness 动态工作流入口：编译 Workflow IR 为 DSH workflow 工具可消费的 meta/script JSON 包，不支持语义回退便携 DAG。
---

# Dynamic Workflow · DeepSeek Harness

当用户要求“跑动态工作流”“多 Agent 编排”“DSH workflow”时加载本技能。

## 执行

1. 读取 `.agents/commands/dynamic.md` 与 `.agents/config/workflow.schema.json`。
2. 若输入不是 Workflow IR，先创建 `.agents/pipelines/<topic>.json`。
3. 编译：

```bash
flow-kit workflow compile .agents/pipelines/<topic>.json --host dsh --dry-run
```

4. 用户确认后正式生成：

```bash
flow-kit workflow compile .agents/pipelines/<topic>.json --host dsh --force
```

5. 读取 `.dsh/workflows/<name>.json`，把其中的 `meta` 与 `script` 作为 DSH `workflow` 工具参数提交；不要执行 `eval()` 或任意拼接脚本。
6. 若编译返回 `WORKFLOW_CAPABILITY_MISMATCH`，改用便携引擎：

```bash
flow-kit workflow dag run .agents/pipelines/<topic>.json --executor claude --isolate --self-heal
```

## 边界

- DSH 当前无原生 journal/resume 与跨子 Agent Token 预算；需要这些能力时走便携 DAG。
- 不在 DSH 工作流脚本中直接执行 shell；确定性命令节点必须回退便携引擎。
- 人工审批、写集、预算、密钥与运行时防御不能被原生编排绕过。
