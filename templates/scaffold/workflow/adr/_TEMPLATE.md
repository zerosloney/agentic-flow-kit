---
状态: proposed
日期: YYYY-MM-DD
主题: <英文 kebab-case，与文件名一致>
---
# ADR — <决策标题>
<!-- flow-kit:if tier=standard,enterprise -->
<!-- 复制本模板为 workflow/adr/YYYY-MM-DD-<主题>.md 后填写。写法与触发条件见 .agents/skills/domain-modeling/SKILL.md -->
<!-- flow-kit:endif -->
<!-- 状态∈proposed/accepted/superseded（ADR 本地枚举，不是 workflow 文档状态机，不经 confirm-doc 迁移）；被取代不删除，改状态并在「取代关系」指向新 ADR -->

## 背景
<为什么现在必须决定；触达面（schema / 契约 / 身份口径 / 存量数据）与不决定的代价>

## 决策
<一句话可判定的决定；谁消费它、从哪个提交起生效>

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| <选定方案> | <取舍> | <风险> | —（选定，依据见下） |
| <备选> | <取舍> | <风险> | <可指认的理由> |

## 后果
- 正面：<得到什么>
- 负面 / 代价：<必须接受什么，含存量数据与迁移口径>
- 术语影响：<新增或改写了 workflow/glossary.md 的哪些行>

## 依据
<spec / incident / 实验输出 / path:line / 用户裁定原话；推断类结论显式标注为推断>

## 取代关系
<无 / 取代 ADR-<日期>-<主题> / 被 ADR-<日期>-<主题> 取代>
