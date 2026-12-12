---
状态: accepted
日期: 2026-12-12
主题: verify-plan
---
# ADR — 运行时验证计划：多命令 + 影响面选测与全量回退
<!-- 本仓自用 ADR；对应「验证计划：多命令 + 影响面选测」 -->

## 背景
`flow-kit runtime run` 之前只有单条 `--verification`，每一步都全量跑；目标项目里已有 `test-impact.mjs` / `test-impact-lib.mjs`，但只接在 `agent-evaluator` 的 pre-push 上。结果是：引擎拥有宏循环，验证却不可组合、不可选测，也不区分“选测通过”和“全量通过”。

## 决策
**用声明式验证计划 + 项目自带 selector 做选测，选不出来一律回退全量**：

| 件 | 落点 | 行为 |
|---|---|---|
| 多命令 | `--verification` 可重复；`verificationPlan.commands` | 按声明顺序执行，首个失败即停，后续命令记入 `skippedCommands`。 |
| 计划文件 | `--verify-plan <file>`，默认 `.agents/config/verify-plan.json` | JSON：`commands: string[]`，可选 `impact: { command, filesFlag?, maxFiles?, timeoutMs? }`。 |
| 选测 | `chooseVerification` | 有 `impact` 且本 run 有 touchedFiles 时，以 `impact.command <filesFlag> a,b,c` 调用 selector；stdout 为 `{commands:[...]}` → `selected`，`{mode:"full"}` → `full`。 |
| 回退 | `parseSelectorOutput` + 退出码 | selector 非零退出、空输出、非法 JSON、无 commands → `fallback-full`，执行计划全量。 |
| 记录 | `state.lastVerification` | `mode: selected\|full\|fallback-full`、`reason`、`selectedFrom`、逐命令 `commands[]`、聚合 `ok/status/stdout/stderr`。 |
| 命令合并 | CLI | `--verify-plan` 的 commands 在前，额外的 `--verification` 去重后追加；续跑未给命令时沿用状态里的计划。 |
| Guard | `runVerificationSet` | 每条命令都走 `guard_shell`；任一 DENIED 即 `blocked`，`guardDecision` 保留首个决定。 |

纪律：
- selector 是项目提供的命令，信任边界等同于 `--verification`；引擎只用 argv 方式执行，不经 shell。
- selector 输出只接受 JSON 契约；解析失败不猜测命令。
- 选测命令集不做白名单扩权：selector 能返回什么就执行什么，但仍在同一 guard / 超时约束下。
- 选测结果每次重新计算，不缓存；`touchedFiles` 来自 receipt（含 executor 的 diff 增强）。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 只支持单命令 | 零改动 | 验证不可组合，全量每步跑 | 引擎闭环不完整 |
| 引擎内置 dotnet TIA | 直接复用现有 map | 只服务 .NET，其他语言套不上 | 与宿主无关的引擎不该绑定测试框架 |
| selector 输出文本解析 | 灵活 | 不可核对，易把日志误当命令 | 契约必须可校验 |
| 选测失败直接判红 | 保守 | 选择器自身故障会误杀整个 run | 回退全量更接近“没选测” |
| 选定：计划 + JSON selector 契约 + 回退全量 | 通用、可核对 | selector 写错会多跑全量；多命令拉长单步 | 在通用性与预算之间取平衡 |

## 后果
- 目标项目可用任意语言/框架实现 selector，只要遵守 `{commands}` / `{mode:"full"}` 契约；现有 `test-impact.mjs` 可包一层适配。
- “选测通过”不会被误读为全量通过：报告与状态都标 `mode` 与 `selectedFrom`。
- 首个命令失败后不再执行后续命令，输出里列出 `skippedCommands`，避免“半截验证”被当成全部跑过。
- selector 每次验证前调用一次；大仓选测自身耗时计入 step，可用 `impact.timeoutMs` 限制。
