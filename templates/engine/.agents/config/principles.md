# 纠偏短名索引

> **用途**：任务中途用短名纠偏，按指针去读权威原文。**本文件只放短名与指针，不复制规则正文**（正文单源在指针处）。
> **用法**：`用「删除优先」再看一遍` / `这步按「证明它能跑」走`。
<!-- flow-kit:if pack=evolution -->
> **回执纪律**：在方案、评审或自愈报告中引用短名时，须同时写明「改变了哪个具体决定」；未改变任何决策的引用视为无效口号（详见 `.agents/commands/review.md`「原则回执」与 `.agents/commands/dag-run.md`「原则回执」）。
<!-- flow-kit:endif -->
> **维护与校验**：本文件仅在 agentic-flow-kit 开发仓内受 principles-pointers 测试全表自动校验（短名唯一、三格结构、指针文件与「」锚点在分发面真实存在、不含单栈/单仓目录噪音、运行时脚本必用 `flow-kit run|hook` 调起式）；装户项目不含该测试，不据此校验。单元格不得塞正文。

## 一、核心设计与减熵（Design）

| 短名 | 何时报它 | 权威指针（单源） |
|---|---|---|
| 删除优先 | 想加抽象、开关或兼容层时 | `AGENTS.md`「最小改动」；`.agents/skills/review-spec/SKILL.md` |
| 单源 | 同一事实要写第二处时 | `AGENTS.md`「单源纪律」 |
| 先问为什么 | 动手改一段不理解的代码前 | `.agents/skills/why/SKILL.md` |
| 修根因 | 症状反复或准备加守卫时 | `.agents/commands/maintain.md` §2 |
| 攻击前提 | 同一前提下两种修法都过不了同一道验证时 | `.agents/commands/maintain.md` §2 |
<!-- flow-kit:if tier=standard,enterprise -->
| 爆炸半径 | 小改动但不确定还会碰坏什么时 | `.agents/skills/blast-radius/SKILL.md` |
<!-- flow-kit:endif -->
| 可实验先跑 | 准备向用户提问前 | `.agents/commands/new-task.md` §1 |

## 二、架构与边界（Architecture）

| 短名 | 何时报它 | 权威指针（单源） |
|---|---|---|
| 边界收口 | 校验、异常、信任边界要散落到各处时 | `.agents/commands/review.md`「入参校验」「导入信任边界」；`AGENTS.md`「全局红线」 |
| 类型面纪律 | 设计 DTO / 状态字段 / 外部输入解析，想让非法状态可表示时 | `.agents/commands/review.md`「P1 应拦」；叠加 api 切面时另见 `.agents/notes/api-surface.md`「契约优先」 |
| 幂等收敛 | 写命令 / 生命周期步骤 / 重试与续跑逻辑，担心中断后重放会重复落账时 | `.agents/commands/pipeline-run.md`「断点续跑 / 重试」「续跑幂等」；`.agents/skills/workflow-closeout/SKILL.md` §5.1 |
<!-- flow-kit:if pack=evolution pack=wiki -->
| 单写者先分离 | 多个 agent / 分支要写同一文件或同一张共享表时 | `.agents/commands/dag-run.md`「Worktree 并发沙箱与三方合并仲裁」；`.agents/skills/wiki/SKILL.md`「单写者」；`.agents/skills/arena/SKILL.md`「单写者」（共享页用 `flow-kit run path-lease.mjs acquire`） |
<!-- flow-kit:endif -->

## 三、验证与证据（Verification）

| 短名 | 何时报它 | 权威指针（单源） |
|---|---|---|
| 证明它能跑 | 准备说「完成」时 | `.agents/commands/stages.md` Test §1、§3 |
| 测行为不测实现 | 写或改测试、判「绿了没有」，或想改既有测试让门通过时 | `.agents/skills/review-spec/SKILL.md`「可观察判据」；`.agents/commands/stages.md` Test §1 |
| 可验证单元 | 拆任务、拆提交时 | `.agents/commands/stages.md` Build §3 |
<!-- flow-kit:if pack=audit -->
| 解释这个数 | 要引用测量值或性能结论时 | `.agents/skills/number-vetting/SKILL.md` |
<!-- flow-kit:endif -->
| 不弱化旅程 | UI 实测前置条件缺失时 | `.agents/skills/verify-ui/SKILL.md`「禁为通过而弱化验证路径」 |
<!-- flow-kit:if pack=evolution -->
| 盲评改动 | 技能/提示词改动要证据时 | `.agents/skills/eval/SKILL.md` |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=standard,enterprise -->
| 多镜拆解 | 复核要覆盖多个风险面时 | `.agents/skills/interrogate/SKILL.md` |
<!-- flow-kit:endif -->

## 四、多智能体协同与自愈（Multi-Agent & Self-Healing）

| 短名 | 何时报它 | 权威指针（单源） |
|---|---|---|
| 守卫上下文 | 准备把长输出贴回主线时 | `AGENTS.md`「上下文纪律」 |
| 先对齐再动手 | 接手、切 worktree、中断续作时 | `.agents/skills/session-resume/SKILL.md` |
| 模型按角色 | 委派实现或复核前 | `.agents/config/model-roles.json`；`.agents/commands/review.md`「执行流程」 |
<!-- flow-kit:if pack=evolution -->
| 视差蒸馏 | 向下游节点或审查者传递上游工单、担心上下文爆炸或角色偏见时 | `.agents/commands/dag-run.md`「角色视差蒸馏」 |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| 异构双审 | 安排实现与审查节点模型、防同族模型自审或只读角色改代码时 | `.agents/roles/independent-reviewer.md`「只读禁令」「跨模型阶梯」；`.agents/commands/dag-run.md`「异构双审与只读双门」 |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| 自愈防震荡 | 自动修复同一报错反复失败、或想把偶发环境故障写入处方库时 | `.agents/skills/diagnose-and-heal/SKILL.md`「自愈预算与环境噪声过滤」；`.agents/commands/dag-run.md`「自主自愈与跨运行处方飞轮」 |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| 并行编排 | 设计选型或多切片覆盖时 | `.agents/skills/arena/SKILL.md` |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=audit -->
| 决策留痕 | 长跑/无人值守要留可复核轨迹时 | `.agents/skills/show-me-your-work/SKILL.md` |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| 暂停留痕 | 长跑中断/离开前要可续时 | `.agents/skills/pause-safely/SKILL.md` |
<!-- flow-kit:endif -->

## 五、治理与元原则（Governance & Meta）

| 短名 | 何时报它 | 权威指针（单源） |
|---|---|---|
<!-- flow-kit:if pack=audit -->
| 规则要执法 | 新增规则或回归条目时 | `workflow/regression-checklist.md` |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=audit -->
| 先升层再写文 | 想靠「写一句规范」防复发时 | `.agents/skills/papercut-fix/SKILL.md` §0 |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=audit -->
| 门轻闭环 | 想新增门/机制、扩门耗时，或发现机制纸面零使用时 | `workflow/gate-cost.md`；`.agents/config/mechanism-registry.md` |
<!-- flow-kit:endif -->
