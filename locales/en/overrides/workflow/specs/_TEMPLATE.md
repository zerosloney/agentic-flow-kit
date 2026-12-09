---
状态: draft
级别: L1
模块: <one of the vocabulary entries; see .agents/config/workflow-modules.txt>
---
# SPEC — <same topic as the entry document>
<!-- Pairs with ../intents/ or ../incidents/; L2/L3 requires a confirmed spec before drafting a plan; for L3 append `确认结果: approved` and `确认时间: YYYY-MM-DD` after approval. Insert [NEEDS CLARIFICATION]: <question> for unresolved ambiguities and clear before approval. -->

对应入口：../intents/YYYY-MM-DD-<topic>.md or ../incidents/YYYY-MM-DD-<topic>.md (keep the actual one)

## 功能行为
<Explain clearly how the feature works; break user / system behavior into subsections, and add diagrams where needed>

## 数据流
<Data source → processing → storage/response; include field mappings, API contracts, and upstream/downstream dependencies>

## 系统改动清单
- Backend: modules / files / API contracts
- Database: none / <table + fields + migration SQL path>
- Frontend: routes / components / stores / api

## 约束遵守映射（对照 AGENTS.md 触达红线）
| Red line | How this spec satisfies it |
|---|---|
| Project architecture red lines (see root AGENTS.md / .agents/hooks/architecture-redlines.json; delete if none) | <How this spec satisfies them> |
| Rules / contracts (coding authority / shared contracts / existing API semantics / global cross-cutting policy) | <Whether touched and compatibility plan> |
| schema / migration SQL | <SQL paths and rollback plan> |
| Frontend project conventions (delete if none) | <Relevant frontend conventions> |

## 验收判据
<!-- Provide an existing file path or full-gate verification command; for manual walkthroughs set status to "人工" and leave evidence empty. -->
| 判据（可观察行为） | 证据（测试文件 / 命令 / 证据文件） | 状态 | 对应验收 |
|---|---|---|---|
| <Behavior 1> | <path or command> | <覆盖 / 未覆盖 / 人工> | <A1 or A1, A3> |

## 风险评估
- <Risk 1> | Mitigation: <test / hook / review>

## 前提质询
<!-- One asserted premise + counter-question per line; if none, write "no key premises" + reason. -->
| 前提 | 反问（对立解读会怎样） | 结论与依据 |
|---|---|---|
| <Interpretation / semantic choice> | <Worst-case consequence of opposite interpretation> | <Chosen interpretation + basis (quote / code / experiment)> |

## 歧义清单
<!-- One row per dimension; all items must be resolved before confirmation. -->
| 维度 | 结论 | 依据 / 问题 | 状态 |
|---|---|---|---|
| 状态与边界 | <Who can do what in which state; authz / concurrency / idempotency?> | <Code path or spec section> | <已定 / 待澄清> |
| 数据口径 | <Nulls, precision, units, time zones, sort stability?> | <Existing implementation or query> | <已定 / 待澄清> |
| 失败路径 | <Rollback, retry, and user error handling on partial failure?> | <Basis> | <已定 / 待澄清> |
| 契约对称 | <Do multiple consumers share semantics; backward compatibility?> | <Consumer list> | <已定 / 待澄清> |
| 存量数据 | <How are historical rows handled; is backfill needed?> | <Data distribution or note> | <已定 / 待澄清> |
| 验收可测性 | <Can each criterion be verified by a single command or test?> | <Test file or command> | <已定 / 待澄清> |

## 假设与推断
<!-- Record only unverified inferences; delete this section if none. -->
| Assumption | Impact surface | What if it does not hold |
|---|---|---|
| <One-sentence assumption> | <Affected modules / endpoints / pages> | <Rework scope and fallback> |

## 确认与复核
- Independent review: <Required for L2/L3: `复核上下文：<session/subagent id>` + conclusion>
- Review conclusion: <delete if none>
- Rework comments: <delete if none>
- Only after confirmation may you draft `../plans/YYYY-MM-DD-<topic>.md`
