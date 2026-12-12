---
状态: accepted
日期: 2026-12-12
主题: runtime-ledger
---
# ADR — Runtime 结果回流台账与修复上下文补全
<!-- 本仓自用 ADR；对应「先做1+2」：运行结果写回台账 + 修复步骤补 diff/片段 -->

## 背景
`flow-kit runtime run` 已经把宏循环、验证回流和状态落盘做完了，但：

1. 状态只落 `.agents/cache/runtime/`（gitignore），`evolve`、`dream`、`observability`、`session-log derive` 都看不到 runtime 的运行结果，执行面不在学习闭环里。
2. 每一步的上下文只有 goal、`git status --porcelain`、历史步骤摘要、上次验证输出、`AGENTS.md` 和代码索引的符号名；修复步骤看不到自己刚改出的 diff，也看不到命中符号的源码行。

## 决策
**把 runtime 接回既有台账，并给修复步骤补最少的代码事实**：

| 件 | 落点 | 行为 |
|---|---|---|
| usage 回流 | `src/runtime/run-ledger.mjs` 的 `recordRuntimeUsage` | 每次终止向 `.agents/usage.jsonl` 追加一行：`role=executor`、`model`、`run`、`outcome=pass\|fail`、tokens、cost、`ref=runtime`；续跑后按 `run + ref` 覆盖同一行，不重复计数。 |
| 失败回流 | `recordRuntimeFailure` | 非 `done` 终止向 `.agents/cache/session-logs/<date>.jsonl` 追加 `failure`，稳定 id `runtime-<runId>-<stopReason>`，重跑去重。 |
| diff | `buildRuntimeDiff` | 对 `touchedFiles` 跑 `git diff HEAD -U2`，前置 untracked 名单，整体 ≤4000 字符；无 HEAD/无改动时为空。 |
| 片段 | `queryCodeIndex` | Top 文件里命中 token 的符号附 7 行窗口，单条 ≤400 字符、总量 ≤2400 字符，按需读文件，不写缓存。 |
| 裁剪 | `fitRuntimeContext` | 顺序：代码片段 → diff 缩到 1200 → 历史/AGENTS → 文件数与符号数；goal、验证输出、touchedFiles 最后保留。 |

纪律：
- 只写 `.agents/usage.jsonl` 与 `.agents/cache/session-logs/`；不改历史行（runtime 自己的行整体替换）。
- 成功不写 failure；失败不写 decision。
- diff/片段是只读投影，不把整文件或整仓塞进 prompt。
- 不新增 mechanism-registry 行：这是执行面回流与上下文装配，不是门禁。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 等 evolve 自己扫 runtime cache | 零改动 | cache 是运行态、可重建、被 gitignore，演进看不到 | 回流失效 |
| 只写 session-log，不写 usage | 简单 | 成本/token 不进 observability，预算无法回看 | 一半闭环 |
| usage 每次追加不去重 | 不重写台账 | 续跑重复计数，成本虚高 | 数据不可信 |
| diff 只给 `--stat` | 省 token | 修复步骤仍看不到具体改动 | 信息不足 |
| 片段给整文件 | 上下文完整 | 直接冲破预算，且与“不要整仓塞 prompt”冲突 | 不可控 |
| 选定：覆盖式 usage + 失败去重 + 有界 diff/片段 | 闭环且可控 | 台账重写需保持其他行原样；词法片段可能截断 | 在可核对与预算之间取平衡 |

## 后果
- `observability` / `evolution` / `session-log derive` 能直接看到 runtime 的 pass/fail、token 与成本。
- 续跑不会重复计数；同一失败原因只记一次，换原因会新增一条。
- 修复步骤的上下文变大，但裁剪顺序固定，超预算时先丢片段再丢 diff。
- 无 `.agents/` 的目标目录会自动创建；只读目录写台账失败不影响 run 结果（返回 `ledger.usage=error`）。
- 同一目标目录并发跑多个 runtime 时，usage 行的“删旧加新”不保证原子性：后写者可能覆盖先写者的行；需要并发时按 run 分目录或串行执行。
