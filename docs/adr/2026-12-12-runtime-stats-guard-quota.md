---
状态: accepted
日期: 2026-12-12
主题: runtime-stats-guard-quota
---
# ADR — Runtime 聚合指标与 Guard 每 run 配额
<!-- 本仓自用 ADR；对应「runtime 聚合指标 + guard per-run 配额」 -->

## 背景
1. `runtime list` 只能逐条列 run，看不出完成率、成本与选测分布；`outcome-metrics` 也没有 runtime 面，L2 执行结果进不了交付结果指标。
2. `--guard` 只按角色与策略逐次裁决，没有 per-run 上限：一个跑飞的循环可以无限次调用 guard_shell，预算栏位只约束模型 token/成本，不约束工具调用。

## 决策
**补一个只读聚合面 + 一个有界调用配额**：

| 件 | 落点 | 行为 |
|---|---|---|
| 聚合 | `src/runtime/runtime-stats.mjs` 的 `computeRuntimeStats` | 聚合 `.agents/cache/runtime/*.json`：按状态计数、完成率（分母只算 done/stopped/blocked）、steps、tokens/cost、duration、verification mode、stopReason、per-executor。 |
| CLI | `flow-kit runtime list --stats [--json]` | 人类可读摘要 + executor 表；`--json` 输出聚合对象（含最近 20 条 run 摘要）。 |
| 结果面 | `outcome-metrics.mjs` 的 `runtime` 节 | 状态与 mode 来自 runtime 缓存，tokens/cost 来自 `.agents/usage.jsonl` 的 `ref=runtime` 行；输出 `Runtime 完成率` 行；两边都缺才入数据缺口。 |
| 配额 | `createGuardGateway({ quota: { maxCalls, used } })` | 每次调用（含被拒）计数；`used >= maxCalls` 时返回 `DENIED_QUOTA`，仍写 `mcp-audit.jsonl`，不执行工具。 |
| 运行时接线 | `runtime run --guard-max-calls <n>` | 启动时把 `maxCalls` 与已用量传给网关；每次验证后把 `calls/denied/maxCalls` 写回 `state.guard`；续跑沿用已用量。 |

纪律：
- 聚合只读状态，不改历史、不重算 run。
- 完成率分母排除 running；`other` 状态单列不并入完成率。
- 时长含续跑挂起时间，只作趋势，不当 SLA。
- 配额按“调用尝试”计数：被策略拒绝的调用也消耗名额，避免拒绝循环绕过上限。
- 配额只覆盖引擎侧网关（runtime 验证）；宿主里的 MCP guard 进程有自己的生命周期，不在本配额内。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 从 usage.jsonl 推导全部指标 | 单源 | 缺 status/steps/mode，推断会造数 | 状态文件才是 run 事实 |
| 只做 `list --stats`，不接 outcome-metrics | 改动小 | 交付结果面仍看不到 L2 | 闭环不完整 |
| 配额按允许调用计数 | 拒绝不占名额 | 拒绝循环可无限审计、刷日志 | 上限失去意义 |
| 配额按 run 持久化在状态里 | 续跑可累加 | 手工改状态可绕过 | 本地运行态没有更强信任根 |
| 选定：状态聚合 + usage 成本 + 尝试计数配额 | 可核对、可续跑 | 时长口径粗；配额只覆盖引擎侧 | 在诚实与可执行之间取平衡 |

## 后果
- `runtime list --stats` 能一眼看到完成率、选测/回退比例与主要停机原因；成本来自台账而不是状态字段。
- `outcome-metrics` 的 `Runtime 完成率` 与 `Guard MCP 拒绝` 并列，能区分“验证没通过”和“验证被配额/策略拦下”。
- 配额耗尽会让 run 以 `blocked / DENIED_QUOTA` 终止，`state.guard.calls` 记录尝试次数，续跑可调大 `--guard-max-calls` 继续。
- 未使用 runtime 的项目会在 outcome 报告里多一条 `.agents/cache/runtime/` 数据缺口，不伪造 0。
