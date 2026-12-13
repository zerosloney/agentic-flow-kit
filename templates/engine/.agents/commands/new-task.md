# New Task · 闭环总入口

> **⛔ 顺序**：先定级 → 先立档 → 逐跳迁移确认（L1 多份首次确认用 `--batch`）→ 才写代码。禁止「先改后补档」。

## 1. 风险定级 (Step 0: 先定级再路由)

| 泳道 | 级别 | 判据 | 确认与审计口径 |
|---|---|---|---|
| **协作道** | **L1** 实现级 | 未命中 L2/L3 的实现级改动 | 一份 plan 即入口（目标 / 红线 / 改动 / 验证 / 验收），不另立 intent；`--batch` 仅限 L1 |
<!-- flow-kit:if tier=standard,enterprise -->
| **防御道** | **L2** 规则/契约 | 见 §L2 触达面闭集（含公共 API/接口契约变动） | spec 确认 $\rightarrow$ plan 确认 $\rightarrow$ 动手；装载 `api-contract-guard` |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
| **防御道** | **L2** 规则/契约 | 见 §L2 触达面闭集（含公共 API/接口契约变动） | spec 确认 $\rightarrow$ plan 确认 $\rightarrow$ 动手 |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=standard,enterprise -->
| | **L3** 数据/运行时结构 | schema / 迁移 SQL / DI 链 / 认证与中间件管线 | 同 L2 + spec 独立复核后放行；装载 `db-migration-guard` |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
| | **L3** 数据/运行时结构 | schema / 迁移 SQL / DI 链 / 认证与中间件管线 | 同 L2 + spec 独立复核后放行 |
<!-- flow-kit:endif -->

> **两问定级**：结构面（schema / 迁移 SQL / DI / 认证管线）→ L3；契约或共享口径 → L2；两者都没有 → L1。
> **提问分型**：能通过实验/查代码/跑评测验证的问题先实测，仅产品与偏好判断升级向用户确认。

### L2 触达面 (闭集，命中任一即 L2)

| # | 类别 | 判据 |
|---|---|---|
| 1 | **编码权威** | 一处生成、多处消费的编码/命名/取号规则 |
| 2 | **共享契约** | 跨模块共享的基类 / DTO 形状 / 公共接口签名 |
| 3 | **既有接口语义** | 既有参数或端点的行为变化（失效变生效、默认值/钳制口径改变） |
| 4 | **全局横切口径** | 错误响应出口、分页与校验口径、聚合投影键 |

> **负例（落 L1）**：纯界面表现/文案/布局改动；仅新增端点或参数且不改既有行为；单模块内部重构且无对外契约变化；模块内私有类型。
> **默认档**：红线全不勾即 L1。判低会被 `check-loop` 拦截升级。

## 1b. todo 播种

定级后、动手前，把所选命令的步骤标题复制到 todo 列表；跳过的步骤保留并注明 `skip: <理由>`。

## 1c. 阶段联动协议 (进入即装载 + 自动衔接)

| 阶段 | 进入即装载 |
|---|---|
| Plan（intent） | `grilling`（追问压实目标与边界） |
<!-- flow-kit:if pack=evolution -->
| Plan（intent）· 未决面 | 跨会话未决面按需用 `wayfinder` |
<!-- flow-kit:endif -->
| Design（spec） | `grilling` |
<!-- flow-kit:if tier=standard,enterprise -->
| Design（spec）· 契约/Schema/设计 | 契约改动用 `api-contract-guard`；Schema 改动用 `db-migration-guard`；按需 `codebase-design` / `domain-modeling` |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| Design（spec）· 演进 | 按需 `arena` |
<!-- flow-kit:endif -->
| Build | 根因不明读 `why` / `diagnosing-bugs`；修复用 `tdd-cycle`；边界清晰委派 `implementer` |
<!-- flow-kit:if tier=standard,enterprise -->
| Build · 专项 | 专项用 `perf` / `visual-parity` / `api-contract-guard` / `db-migration-guard` |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| Build · 演进 | 按需生成 `dev-tour` |
<!-- flow-kit:endif -->
| Test | 前端改动 `verify-ui`；L2/L3 独立复核 `review-spec`；门禁排障 `diagnose-and-heal` |
| Deploy | 无（走清单与上线授权门） |
| Maintain | `why`；疑难故障用 `diagnosing-bugs` |
<!-- flow-kit:if tier=standard,enterprise -->
| Review（横切） | `review-spec`；高风险 diff `interrogate`；影响面 `blast-radius` |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
| Review（横切） | `review-spec` |
<!-- flow-kit:endif -->

- **自动衔接**：阶段确认并留痕后自动进入 `next` 指向的下一阶段；**人件门不自动越过**，到确认点即停等用户放行。

## L0 极简道

适用（必须全部成立）：
- 用户已明确认可这是小改、不必立计划（如「改个错字」「纯格式调整」「这条直接改」），且原话可落到 `L0:` 行；
- 产品面 ≤5 文件、未命中 L2/L3、非数据维护 SQL 执行、不新增依赖或构建步骤；
- 改动是机械性的：纯文档 / 注释 / 格式 / 拼写 / 重命名，或不改变既有行为的微修。

不属于 L0（任一命中即至少 L1：先立 plan，`confirm-doc` 收到 approved 再改码）：
- **新增导出、公开函数 / 类型 / 常量、新代码文件，或新增 / 修改测试**——这些都在扩大行为与验收承诺面；
- 任何用户可见或输入输出行为变化；
- 用户消息是模糊授权或全流程委托（「按项目流程来」「自己看着办」「用你的判断」「尽快上线」「你决定」）；
- 计划 / 确认链已缺失，想用 L0 补流程。

流程：定级 → 改码 → `flow-kit run verify.mjs --face`/`--scope` 通过 → 单笔 commit（消息体含一行 `L0: <机械类别> · 用户认可「<原话>」`）。
机器面：commit-msg 门拒绝含测试面、新增文件或新增 `export` 的 L0；被拒绝就转 L1，不要改判据硬凑。

## L1 快速道

命中 L2 或 L3 请转 `.agents/commands/stages.md`；L1 仅走以下 6 步：

> **接手/恢复**：新会话先读 `.agents/skills/session-resume/SKILL.md` 对齐当前进度。

1. **定级**：按 §1 确认未命中 L2/L3，写入 plan frontmatter `级别: L1`。
2. **检索**：`flow-kit run kb-search.mjs --scope workflow --module <module> "<关键词>"`；命中已有 spec 或同类 incident 时先对齐结论，避免重复新建。
3. **立 plan**：`flow-kit run fill-plan.mjs --level L1 --topic <主题> --output workflow/plans/<YYYY-MM-DD>-<主题>.md`（无历史事故且无红线时可加 `--lite` 生成三节精简版），填实目标、改动方案与可测试验收标准。
4. **确认后动手**：`flow-kit run confirm-doc.mjs <plan> --delegated "<用户原话>"` 将状态推至 `approved`（同一句原话覆盖多份 L1 时首次使用 `--batch`；改承诺面须重新确认并 `--reconfirm`；同批被拆开后的受控重来：先 `--revert --delegated "<该次放行原话>"` 撤销已批准的份，再 `--batch` 一次确认——不要手改状态行）。修复类任务改码前执行 `flow-kit run fix-task.mjs start`，关单后 `stop`。
5. **验证**：执行 `flow-kit run verify.mjs --scope`；涉 UI 改动走 `.agents/skills/verify-ui/SKILL.md`；触及 `.agents/skills|commands|roles` 时跑 `flow-kit run agent-eval.mjs check`。
6. **关单提交**：`approved` 由确认台账留痕，无需中间提交；完成实现与 `verify` 后跑 `confirm-doc.mjs` 将 plan 置 `done`，代码 + plan(done) + 确认分片 + 凭证可同一笔提交（走 `.agents/skills/workflow-closeout/SKILL.md` 时它只提交文档与凭证，代码先自行提交）。

## 2. 级别子路由

任务类型总路由见根 `AGENTS.md` §4；修复类按级别分流见 `.agents/commands/maintain.md` §3。

## 3. intent 豁免规则

| 场景 | 判据 | 处理 |
|---|---|---|
| **AI-Native 引擎面** | 根 `AGENTS.md` §4 引擎面豁免 | 豁免三件套与确认门，Conventional Commits 直接提交 |
| **wiki 文档调整** | 根 `AGENTS.md` §4 wiki 豁免 | 豁免三件套与确认门，`docs(wiki)` 直接提交 |
| **bootstrap 类改动** | 引入规则本身 | 豁免 intent，提交信息声明 `bootstrap` |

## 4. 闭环兜底

- 门禁规则单源在 `.githooks/` 与 `.agents/hooks/`；禁止使用 `--no-verify` 绕过本地门禁。
