# workflow — AI 驱动闭环流程

本目录是工作流任务文档的承载区（`solo` / `team` / `enterprise` 三档均安装同一套核心工作流文件）：
- **日常与分级流**：统一提供 `intents/`、`specs/`、`plans/`、`incidents/`——日常 L0/L1 改动用轻量 `plan`，涉及核心行为、契约或数据结构的 L2/L3 改动按 `intent` → `spec` → `plan` 推进；已有 Jira / GitHub Issues / 飞书需求时，可在 `intent` 中直接挂外链，不必在仓库内重复抄写正文。
- **治理档位分化（`--tier solo|team|enterprise`）**：只区分工程治理强度（本地门禁 / CI 阻断策略 / `enterprise` 宿主加固与证明链），lean 档精简治理仪式内容，不裁剪工作流文件。
- **审计扩展包（`--pack audit`）**：按需启用派生索引（`INDEX.md`、`effective-policy.md`）、月度分片台账与完整溯源链。

> 引擎配置参考与历史设计文档随包携带，使用 `flow-kit docs` 查阅，不写入业务仓库。

## 目录结构

| 目录 | 放什么 | 命名 |
|---|---|---|
| `intents/` | L2/L3 需求入口：背景、目标/非目标、验收标准、触达红线（可引用外部 Issue 链接） | `YYYY-MM-DD-<topic>.md` |
| `specs/` | L2/L3 设计规格：功能行为、数据流、改动面、约束映射与验收判据 | 与入口同名 |
| `plans/` | L1 任务入口 / L2/L3 实施计划：改动方案、任务拆解、验证与验收 | `YYYY-MM-DD-<topic>.md` |
| `incidents/` | 事故复盘：时间线、根因、防复发验证与改进项 | `YYYY-MM-DD-<topic>.md` |
| `evolution/` | 周常离线演进报告与提案（生成物，不走状态机；`flow-kit evolve` 产出） | `<date>.md` / `<date>-proposals.md` |

<!-- flow-kit:if pack=evolution -->
文件名统一使用英文 `kebab-case`（如 `2026-12-01-user-profile-cache.md`），避免中文文件名。启用 `audit` 包时另含探索态决策地图 `decision-maps/`（用法见 `.agents/skills/wayfinder/SKILL.md`）。
<!-- flow-kit:endif -->

## 文档协议

四类文档头部均采用受限 YAML frontmatter（每行 `键: 值`）：
- `状态`：`intent` / `spec` / `plan` 取 `draft | approved | done | superseded | cancelled`；`incident` 取 `open | fixed | closed`（补充说明写 `备注:` 键）。
- `级别`：`L1 | L2 | L3`。
- `日期` / `发现`：`YYYY-MM-DD`（缺失时回落文件名前缀日期）。
- `模块`：取值见 `.agents/config/workflow-modules.txt`。
- L3 `spec` 额外填写 `确认结果` 与 `确认时间`。

**核心纪律**：
1. **模糊点显式标出**：起草或修订遇到无法自行决策的歧义时，在原地插入 `[NEEDS CLARIFICATION]: <一句话问题>` 并向用户求澄清；状态推进 `approved` 前须清零。
2. **先确认后改码**：状态流转由 `flow-kit run confirm-doc.mjs` 写入（禁止手改 frontmatter 状态）；`approved` 之后的承诺面（目标 / 红线 / 改动方案 / 验收判据）如需修改，须重新确认后执行 `confirm-doc <doc> --reconfirm --delegated "<原话>"`。
3. **只读模板**：各子目录下的 `_TEMPLATE.md` 仅供复制填写，不直接修改模板本身。

## 常用命令

- **发起任务**：参照 `.agents/commands/new-task.md` 定级，或运行 `flow-kit workflow new --topic <kebab-case> [--level L1|L2|L3] [--lite]` 创建草稿。
- **状态与校验**：`flow-kit workflow status` 查看活跃任务；`flow-kit workflow check [--strict]` 校验规范与配对完整性。
- **实时看板**：`flow-kit workflow board [--port 8933]` 拉起本地只读看板。
- **搜索与归档**：`flow-kit run kb-search.mjs "<关键词>"` 检索历史文档；`flow-kit workflow archive [--execute]` 清理历史终态文档。
- **查阅引擎文档**：`flow-kit docs [configs|mechanisms|pipeline|steering]`。

## 执行模型与级别路由

- **L0 极简道**：小范围确定性改动直接实现、验证并通过单笔 commit 附 `L0: <判据>` 落库。
- **L1 快速道**：一份 `plan` 起步，完成实现与 `verify` 后关单（L1 普通需求：`approved` 由确认台账留痕、无需中间提交；代码 + plan(done) + 确认分片 + verify 凭证可同一笔提交）。
- **L2 / L3 阶段流**：`intent` → `spec`（含独立复核）→ `plan` → 实现与验证 → 关单（详见 `.agents/commands/stages.md`）。
<!-- flow-kit:if pack=audit -->
- 委派与自做记录使用 `workflow/delegations.md` 时，被委派方按 `<子智能体/角色>@<模型族>` 记录（存量行不回补）。
<!-- flow-kit:endif -->
- 独立复核不可降级为主智能体自查；子智能体不得越过用户确认门，也不得自行提交或发布。
