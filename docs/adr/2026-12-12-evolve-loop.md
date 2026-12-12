---
状态: accepted
日期: 2026-12-12
主题: evolve-loop
---
# ADR — 自演进闭环的时钟：离线 evolve + 台账派生经验 + memory 检索
<!-- 本仓自用 ADR；对应 BACKLOG 面「AI-Native 差距」第二批（闭环自己转） -->

## 背景
第一批把保证矩阵与评测凭证做实后，仍有一个结构性缺口：`dream-run`、`agent-eval`、`outcome-metrics`、`agg-skill-usage` 都是「记得跑才有」的工具；CI 只能校验凭证新鲜度，不能替人踩油门。会话经验也依赖智能体手动 `session-log append`，零提及无法区分「没装载」与「没记录」。

结果：自愈 / 自优化是能力，不是闭环；发现问题的延迟由人的注意力决定。

## 决策
**进，闭合为「离线编排 + 定时触发 + 提案待人裁」三件套**：

| 件 | 落点 | 行为 |
|---|---|---|
| `flow-kit evolve` | `templates/engine/.agents/scripts/evolve.mjs` + `flow-kit evolve` | 串联 `session-log derive` → `dream-run --no-judge` → `agent-eval status` → `outcome-metrics` → `agg-skill-usage`，落 `workflow/evolution/<date>.md`；`--propose` 另出提案清单。 |
| 周常触发 | `templates/git/.github/workflows/ci.yml` 的 `schedule` + `evolve` job | 周一 04:17 UTC 跑离线审计，上传 `workflow/evolution/` 工件；只出报告，不自动 commit / 合并。 |
| 台账派生经验 | `session-log.mjs derive` | 从 `verifications.jsonl`、确认台账、`reviews.d` 派生 failure / decision / correction 事件；稳定 id 去重，重跑幂等；短摘录 + 密钥形态脱敏。 |
| memory 检索 | `kb-search.mjs --scope memory` | 把 `workflow/adr/`、`workflow/glossary.md`、`workflow/decision-maps/` 纳入检索；不改四类状态机。 |

纪律：
- 提案按主体指纹去重，状态记在 `.agents/cache/evolution-proposals.json`（运行态，可丢）；已报问题不重复刷屏。
- `evolve` **不调用模型**、不改技能正文、不自动 commit / push / 合并；所有改动仍需人裁 + 行为评测。
- `session-log derive` 只写 `.agents/cache/session-logs/`（gitignore）；不复制文档正文，只留路径、套件名、短摘录。
- `kb-search --scope memory` 是检索面扩展，不改变 workflow / wiki 既有口径；`all` 默认多一节 memory。
- 不新增运行时门禁机制；`evolve` 复用既有 dream / eval / metrics 机制，不登记新 `mechanism-registry` 行。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 继续靠人记得跑 | 零改动 | 闭环时钟仍是人的注意力；自演进名不副实 | 与第一批「可证明」方向冲突 |
| evolve 自动改技能 / 开 PR / 合并 | 最自动 | 越权改敏感面、无人复核；与「提案待人裁」纪律冲突 | 自动化不能越过独立复核与 eval |
| 在 CI 里直接调模型 | 全自动 | 零依赖、凭据边界、模型路由不可控 | 与仓库约束冲突；只做离线确定性编排 |
| 离线编排 + 定时 + 提案（选定） | 时钟自动、裁决留人 | 报告需要人读；提案可能重复 | 在自动化与治理之间取平衡 |

## 后果
- 安装侧 GitHub CI 多一个周常 `evolve` job；PR / push 的 `verify` 不变。Azure / GitLab 用平台 schedule 触发同一命令（模板不自动改远端）。
- 新装项目首次 `evolve` 会报「补齐台账」类提案；这是缺源如实报告，不是缺陷。
- `session-log derive` 让 dream 的 H/H2 阶段在无人写日志时也有输入；但「零提及 ≠ 未装载」的边界不变。
- `kb-search --scope all` 输出多一节 memory；既有 `--scope workflow|wiki` 逐字不变。
- 后续若要自动开 PR，只能作为 `--propose` 的下游人工动作，不在本 ADR 授权范围内。
