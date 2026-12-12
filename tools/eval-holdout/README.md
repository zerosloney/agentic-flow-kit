# eval-holdout — 未公开行为评测任务集

本目录只存在于 kit 仓库，**不随安装落盘**。用途：给 `agent-eval` v2 提供安装树之外的 holdout 任务集，避免被测智能体直接读到题目。

用法（在装有 agent-eval 的项目里）：

```bash
flow-kit run agent-eval.mjs record \
  --pass-rate 0.9 --tasks 10 --model <model> --runs 3 \
  --holdout <path-to-this-dir>/tasks.tsv --holdout-pass-rate 0.9
```

或在配置里固定：

```json
{ "holdout": "../eval-holdout/tasks.tsv", "requireHoldout": true }
```

纪律：
- 任务集内容变化会改变 `holdoutSignature`，旧凭证自动失效；新增/修改任务后必须重跑。
- 任务描述只写**可观察行为**，不写实现路径；判分由独立评估者按 `expected` 复核。
- 不要把本文件复制进目标项目；需要项目自有 holdout 时另建，并同样放在安装树之外。
