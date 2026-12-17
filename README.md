# agentic-flow-kit

AI-Native 工作流引擎：**工作流面**管任务怎么从需求跑到关单与自愈演进，**工程治理面**管多宿主接线、规则引擎、门禁、权限、观测怎么落地。以零依赖安装器分发——一条 `npx` 命令把整套引擎装进任意项目，只依赖 Node.js ≥ 22 内置模块。

- **零依赖**：引擎与安装器全部 Node 内置模块，无 Python、无框架。
- **15 宿主一次铺开**：trae / codebuddy / codex / codeartsdoer / claude / opencode / qwen / pi / cline / commandcode / cursor / qoder / zcode / dsh / antigravity；能力单源在 `src/hosts/registry.mjs`，新宿主可作插件接入。
- **前沿自演进与闭环（v2.13.0）**：集成处方自愈飞轮、动态测试影响图（TIA）、语义沙箱符号授权、双模型独立背书、防洪熔断、时序复盘、影子试跑与技能自优化 8 大演进机制。
- **周常离线闭环（evolve）**：`flow-kit evolve` 串联会话经验派生、dream、评测状态、结果指标与技能候选，落 `workflow/evolution/` 报告与提案；GitHub CI 模板带周常 schedule，只出报告不自动合并。
- **混合运行时（L2）**：`flow-kit runtime run` 由引擎拥有任务循环、上下文、验证回流、预算与断点；单步模型推理仍交给 claude/codex/gemini 或 `cmd:` 执行器；`--guard` 让引擎侧验证走共享 Guard Gateway（策略 + hook + 审计，`--guard-max-calls` 设每 run 配额），验证支持多命令与影响面选测/全量回退（`--verification` 可重复、`--verify-plan`）；上下文自动带代码符号/导入索引与有界 diff（`--code-index off` 可关），终止后用量/失败写回 `.agents/usage.jsonl` 与 session-log，`runtime list --stats` 汇总完成率/成本/停机原因，`status/list/trace` 可回查；`runtime trace --run <id>` 输出单步 Guard 轨迹归因，并与 `flow-kit hud` 看板同源展示。
- **多层声明式规则引擎**：统一项目、租户与企业级规范，单源预算与健康审计。
- **幂等安装与升级**：`install-manifest.json` 记文件哈希，冲突默认跳过、`--force` 覆盖；`upgrade` / `adopt` / `prune` / `diff` 全生命周期可回查。
- **双语**：`--lang zh-CN`（默认）或 `en`，语言包覆盖文档、提示词、脚手架与安装器输出。
- **交互向导**：交互终端裸跑进 TUI；非交互自动降级编号问答。

## 两大能力面

### 工作流：任务怎么跑

- **风险定级路由**（`new-task`）：L1 / L2 / L3 判级 + 触达面闭集，判低有机器硬拦；L0 / L1 走快速道。会话入口由 `SessionStart` 腿注入指针式路由令（仅 claude 有官方实证，`session-context.local.json` 可关）。
- **手动阶段流**（`stages`）：Plan 立 intent → Design 起 spec → Build 起 plan + 实现 → Test 静态门 + 独立复核 + 关单；L2 / L3 强制独立复核（新会话、固定 git range）。
- **全自动执行器**（`pipeline-run`）：单命令驱动状态机，`PIPELINE-STOP` 停机点分流（工单 / 人件门原话代录 / 门失败 / 完成）；`onFail` 失败路由 + 重试预算 + 断点续跑；产物落 `workflow/tasks/<task>/`，与手动路径隔离。**实战已验证（2026-11-18）**：首个端到端真实 run 通过（22 门 / 3 确认 / 3 提交，台账配对成立）；启用前建议先跑 `check-pipeline-state.mjs` 静态闭包检查。
- **自愈与进化飞轮**：
  - **知识处方自愈**（`healing-recipes.json`）：门禁失败自动匹配历史处方并退火执行，修复成功沉淀为资产，消除人工打断。
  - **动态测试影响图**（TIA，`dynamic-test-impact.mjs`）：基于 git diff 逆向拓扑生成受影响测试建议；当前为 advisory，CI 与正式验证仍运行全量测试。
  - **异构独立复核与双模型背书**（`model-roles.json` / `independent-review.mjs`）：重大路径（L2/L3）独立复核代码 diff，强制异构模型家族交叉背书。
  - **受控无头驱动与隔离影子试跑**（`shadow-run` / `headless-driver.mjs`）：在隔离临时沙箱试跑变更，步数预算与状态指纹掐断死循环。
  - **全生命周期时序复盘**（`timeline` / `timeline-trace.mjs`）：归一化重放任务事件、commits 与台账，控制台 ASCII 表与 Mermaid 序列图一键导出。
  - **技能自优化**（`optimize-skill` / `skill-optimizer.mjs` / `eval`）：从会话经验与失败中挖掘优化点，5 维效能评分卡双臂对比与零回归防退化。
- **任务投影与工作流命令**：通过 `workflow` / `pipeline` 命令族（`check` 编排规范体检、`build` 任务索引重建、`status` 活跃任务与执行透视、`board` 实时看板、`archive` 批量归档、`new` 任务创建脚手架、`step`/`next` 单步步进、`start`/`abort` 任务起止、`watchdog` 看门狗巡检与紧急熔断、`scope`/`diff-scope` 改动范围与语义沙箱护栏、`test-impact`/`impact-tests` 测试影响建议（advisory））实现工作流生命周期控制，配合本地 SSE 看板（`workflow-board-server.mjs`）与 `workflow/INDEX.md` 聚合任务投影。
- **动态工作流 IR 与宿主编译**：`workflow compile` 把同一份 JSON IR 编译为 Claude Code JS、ZCode `.dwf.ts` 或 DeepSeek Harness `{meta, script}` 包；原生能力不足时回退便携 DAG。`workflow journal` 统一登记原生 run、产物与便携 DAG 快照。
- **一致性与证据链**：`workflow conformance` 用确定性假运行时对比三宿主脚本 trace；`workflow compile --all-hosts --report` 输出能力矩阵与降级建议；journal 采用追加式哈希链事件日志，支持校验、重放和节点级文件/命令证据绑定。
- **原生运行与调度增强**：`workflow bridge` 归一化导入 Claude/ZCode/DSH 原生运行快照；`workflow verify-plan` 生成风险感知验证计划；`workflow schedule` 估算成本、时延与关键路径并推荐模型档位；`workflow approvals` 提供跨运行审批工作台。
- **平台化控制面**：`platform snapshot/status` 聚合 Workspace 成员仓、DAG 运行、审批与事件链；`platform serve` 提供仅绑定 `127.0.0.1` 的零依赖 HTTP API，支持 Bearer Token 和审批操作。
- **证据链**：确认台账（原话代录 + 对质）、独立复核落盘、verify 证据绑定 runId、Spec / Tasks / Verify 三件套（`check-spec-packages` 可入 CI）。
- **观测**：usage 凭证采集（`PostToolUse(Agent)` 观测腿，缺字段零写入）、observability 聚合、门禁墙钟预算（advisory，数据驱动退役）。行为评测 v2（`agent-eval`）支持 holdout 签名、多轮 `runs`、成本/时延字段与预算阈值，`agent-evaluator --runs` 聚合均值/方差；`outcome-metrics` 汇总 Guard MCP 的放行/拒绝/fail-closed 计数。
- **记忆与检索**：`session-log derive` 从验证/确认/复核台账派生经验事件（稳定 id 去重、密钥形态脱敏）；`kb-search --scope memory` 覆盖 ADR、术语表与决策地图。

#### 执行面选择（按需选用，避免混用）

| 执行面 | 推荐入口 | 适用场景与状态落点 |
|---|---|---|
| 手动阶段流（默认主推） | `new-task` + `stages`（辅助：`flow-kit workflow check\|new\|scope`） | 日常交互式 L0–L3 开发；状态落 `workflow/{intents,specs,plans,incidents}/` |
| 单仓自动状态机 | `flow-kit pipeline start \| step`（底层 `flow-kit run pipeline-run.mjs`） | 需停机点分流与 `onFail` 重试；落 `workflow/tasks/<task>/`（与手动流互斥） |
| 声明式多智能体 DAG | `flow-kit workflow dag` / `compile` | 多节点并行、隔离 Worktree 仲裁或跨宿主 IR 编译；落 `.agents/cache/dag-runs/` |
| L2 混合运行时 | `flow-kit runtime run \| status \| trace \| list` | 引擎接管宏循环、符号索引上下文、Guard 配额与单步审计轨迹归因（联动 `flow-kit hud`）；落 `.agents/cache/runtime/` |

### 工程治理：怎么管住

- **声明式规则引擎**（`rules`）：多层规则继承与覆盖，单源审计常驻面体积与条目数预算，防止上下文与规范膨胀。
- **Hook 中性规格编译**：`gates.json` 单一事实源，按 15 宿主 schema 编译接线（含 Codex 用户级 hooks、CodeArtsDoer `.github/hooks`），托管条目幂等合并、用户条目保留；宿主不支持的规格降级为 doctor guarantee advisory。`doctor --matrix` 逐宿主输出 write / shell / readonly / session / model / usage / mcp 保证矩阵；enterprise 档对缺失必需保证的宿主默认安装告警、体检期 fail，需安装期硬拦时加 `--require-guarantees`。
- **权限与沙箱编译**：allow / deny / ask 同源编译到各宿主；企业档按宿主能力分级加固。容器执行统一加 `--init` / `--cap-drop ALL` / `no-new-privileges`；`flow-kit sandbox enter` 提供硬化交互会话入口，供无 hooks/MCP 宿主在容器内运行 Agent。
- **语义沙箱与符号级授权**（`sandbox-capabilities.json`）：plan 内细粒度声明 `symbols:` / `freeze:` 白名单，写前拦截越权改写与公共接口破坏。
- **并发防洪与队列熔断**（`concurrency-control.mjs`）：令牌桶流控与滑动窗口熔断器，防多 Agent 刷爆 API Token 或死循环。
- **MCP 接线**：`servers.json` 声明，安装器编译到宿主配置。`flow-kit mcp guard` 提供带外强制中介：`guard_write` / `guard_patch` / `guard_delete` / `guard_shell` / `guard_commit` 复用 pre-write/pre-shell 判据，动作前 fail-closed，并写 MCP 审计台账；`--print-config` 输出 MCP 客户端接线片段。`install/upgrade --guard-mcp [--guard-role coder]` 自动向所有 MCP-capable 宿主注入 `flow-kit-guard`，`--no-guard-mcp` 摘除，`doctor` 对缺失/role 漂移判 fail；`--guard-strict` 在声明了 `permissions.guardStrict` 的宿主（claude / qwen / opencode）上 deny 原生写/命令工具，只留 guard MCP。
- **模型按角色**：code / judgment / review 三角色，安装时探测推荐或手填，按宿主注入或继承。
- **门禁与体检**：`doctor`（含 `--attest` 安装证明链）、`check-local-gates` 墙钟预算门、`diff` 漂移比对。
- **布局治理**：栈 profile（dotnet / node / typescript / rust / go / java / python / cpp / empty）、档位 tier（`lean`/`solo`、`standard`/`team`、`enterprise`）、可选能力包 `--pack`（`wiki` / `pr-review` / `audit` / `evolution` / `all` / `none`）、项目形态 / 端口 / 脚手架档位（`--product` / `--api-port` / `--web-port` / `--scaffold`）、devcontainer 校验 / 构建、CI 按远端择一（GitHub / Azure / GitLab）、多仓 workspace 聚合。引擎参考手册保留在包内，按需通过 `flow-kit docs [topic]` 查阅。

## 引擎图表

### 工作流：一轮任务的生命周期

```
需求
 │
 ├─ new-task 定级（L1 / L2 / L3，两问定级 + 触达面闭集；判低 → 机器硬拦）
 │
 ├─ L0 / L1 快速道
 │    plan 即入口 ──→ 实现 ──→ 静态门 ──→ 关单
 │
 └─ L2 / L3 四并一阶段流（手动路由，stages）
      Plan ──────→ Design ─────→ Build ──────→ Test ──────→ 关单
      (intent)     (spec)        (plan+实现)    (静态门+独立复核)
         │            │              │              │
         └────────────┴──────────────┴──────────────┘
            每阶段：人件门确认（原话代录入台账）/ 独立复核（L2/L3 强制）/ 产物落盘

全自动执行器（pipeline-run，与手动路由二选一，禁混用）：
  triage → intent → spec → plan → implement → verify ──(TIA建议/全量验证)──> review → closeout → done
    │         │        │       │         │        │ (失败自愈处方)      │ (双模型背书)
    └─────────┴────────┴───────┴─────────┴────────┴─────────────────────┴─────────────┘
      停机点：work-order 工单 ｜ await-confirm 人件门 ｜ gate-fail → 处方自愈 / onFail 退回
      防护面：语义沙箱（符号授权）｜ 并发防洪熔断 ｜ 影子试跑（shadow-run）
      可观测：时序追踪（timeline）｜ 技能自优化（optimize-skill）｜ 效能评分卡（eval）
```

### 治理面：引擎如何落到项目

```
目标项目
├─ .agents/            引擎声明面
│  ├─ skills/  roles/  commands/     技能 · 角色契约 · 命令手册
│  ├─ config/                         机器可读策略（pipeline · gates · model-roles · rules）
│  └─ scripts/  hooks/                运行时实现（随包分发，由 flow-kit 调度）
├─ workflow/           数据资产（任务文档 · 台账 · 证据 · 看板）
└─ 宿主目录/            .claude/  .codebuddy/  …   各宿主原生声明面（命令 / agent / 技能）

        ↑ install · upgrade · adopt · prune · diff
          （manifest 哈希记最终文本 · 冲突默认跳过 · adopt 接管 · prune 清孤儿）

agentic-flow-kit
├─ src/hosts/registry.mjs    宿主能力单源（15 宿主 × 命令 / 技能 / hooks / 模型 / 工作流）
│  ├─→ gates 编译      gates.json → 各宿主 hook schema
│  ├─→ 权限编译        allow / deny / ask → 宿主权限配置
│  ├─→ MCP 编译        servers.json → 宿主 MCP 配置
│  └─→ 模型注入        code / judgment / review → 宿主 agent 模型
├─ src/install/packs.mjs     档位分化与 --pack 能力包单源（参考手册留包内，`flow-kit docs` 查阅）
├─ doctor · check-local-gates    体检 · 安装证明链 · 墙钟预算门
└─ bin/flow-kit.mjs              命令入口（install · upgrade · docs · run · hook · TUI · 演进命令）
```

## 快速开始

```bash
# 个人模式（核心工作流全套、lean 档精简治理仪式；仅本地门禁、不生成 CI）
npx agentic-flow-kit install --agent claude --tier solo --lang zh-CN --stack node --target .

# 团队协作模式（默认 standard/team 档：仅业务 CI；按需叠加可选能力包）
npx agentic-flow-kit install --agent claude --tier team --pack wiki,pr-review --lang zh-CN --stack dotnet --target .

# 或全局安装（包名 agentic-flow-kit，命令名 flow-kit）
npm install -g agentic-flow-kit@latest     # 需钉版本用 @<version>
flow-kit install --agent claude --lang zh-CN --stack dotnet --target .

flow-kit docs                             # 列出包内引擎参考手册专题
flow-kit docs configs                     # 查看项目级门禁配置与未配置语义
npx agentic-flow-kit doctor --target .    # 装后体检
npx agentic-flow-kit                      # 交互终端裸跑 = TUI 向导
```

可选能力包（`--pack`，可重复或逗号分隔；三档默认均为关闭，按需开启，支持 `all` / `none`）：

| 能力包 | 启用内容 |
|---|---|
| `wiki` | 项目内 `wiki/` 知识库目录、HTML 总览看板与 `wiki-compiler` 角色 |
| `pr-review` | 多角色 PR 评审面板（`pr-finder` / `pr-verifier` / `pr-adjudicator`）与 `tfs-pr` 技能 |
| `audit` | 派生审计视图（`workflow/INDEX.md`、`workflow/effective-policy.md`、`.agents/notes/engine-map.md`）、分片台账与审计规范面 |
| `evolution` | `dev-tour` 看板、evals、`optimize-skill`、`shadow-run`、`timeline` 与 `dream`/`arena` 演进资产 |

Markdown 模板可用 `<!-- flow-kit:if pack=... -->` … `<!-- flow-kit:endif -->` 条件块按档位/能力包保留内容，`npm run lint:templates` 的 closure / directives 面保证安装产物无悬空引用、标记语法合法（非 Markdown 模板不得使用标记）。

脚本与 hook 随包运行时分发，目标项目内只落声明面（不复制 `.agents/scripts`）；执行统一走 `flow-kit run <script>` / `flow-kit hook <hook>`——需 `flow-kit` 在 PATH（全局安装即满足；CI 用 `npx --yes agentic-flow-kit`）。

| 命令 | 作用 |
|---|---|
| `install` | 从零安装；`--agent` 可重复，`--auto-hosts` 探测现有宿主目录，`--tier solo\|team\|enterprise` 分级工程治理、`--pack` 按需叠加扩展能力包 |
| `add-host` / `remove-host` | 追加 / 移除单个宿主的适配层与技能面（引擎、栈、其他宿主保留） |
| `upgrade` | 按 manifest 重放模板升级；支持 `--tier` / `--pack` 调整档位与能力包，冲突默认跳过、`--force` 覆盖 |
| `docs` | 阅读包内保留的引擎参考手册（`flow-kit docs [topic]`，支持 `configs`、`mechanisms`、`evolution`、`module-map` 等，无需写入目标项目） |
| `adopt` | 接管已有或半安装目录并播种 manifest（`--dry-run` 零写入） |
| `adopt-ci` | 接管已有 GitHub Actions / Azure Pipelines / GitLab CI：以托管块合并引擎门禁，保留用户 job 与配置；支持 `--dry-run`、幂等升级与卸载剥离 |
| `delivery` | `attest` / `verify` 交付证明；`record` / `promote` / `rollback` 制品晋升与部署记录；`observe` / `status` 绑定部署记录与制品写入运行观察、聚合健康状态并输出 advisory 回滚建议；`observe --input` 可导入 CI/CD、APM、巡检指标 JSON，`--incident` 校验真实事故引用，失败观察可用 `--create-incident` 生成事故并在恢复后回填时间线；`check` 提供只读健康门禁，支持 degraded/insufficient-data 策略与观察新鲜度检查；Production 必须审批 |
| `prune` | 删除 manifest 登记、当前模板已无的孤儿文件 |
| `uninstall` | 删除全部托管文件（用户改过的默认保留，`--force` 覆盖） |
| `diff` / `status` | 只读对比 manifest / 磁盘 / 模板；或摘要输出安装状态 |
| `doctor` | 体检 manifest、在位文件、git 配置、钩子、宿主接线；`--deep` 跑本地门禁，`--attest` 出安装证明链 |
| `workflow` / `pipeline` | 工作流与流水线：`check` 校验编排规范与闭包、`build` 重建任务投影与 INDEX、`status` 查看活跃与执行流、`board` 实时看板、`archive` 批量归档、`new` 任务脚手架、`step`/`next` 单步推进、`start`/`abort` 任务起止、`watchdog` 看门狗巡检与熔断、`scope`/`diff-scope` 范围与沙箱护栏、`test-impact`/`impact-tests` 测试影响建议（advisory，CI 仍全量）、`handoff` 上下文收敛与任务交接卡片、`import` 外部需求导入、`compile` 编译原生动态工作流、`conformance` 跨宿主语义一致性、`journal` 统一运行台账与证据链、`bridge` 原生运行导入、`verify-plan` 智能验证规划、`schedule` 成本时延调度、`approvals` 审批工作台、`dag` 多智能体编排、`ticket` 工单、`heal` 自愈、`worktree` 隔离 |
| `wiki` | 知识库引擎：`check` 校验三方一致性、`build` 重新生成看板与索引、`search` 语义检索知识库 |
| `mcp` | MCP 策略与门禁：`audit` 查询调用审计、`check-call` 按角色预检单次调用、`policy` 查看网关策略、`stats` 统计拦截、`serve` 启动内置只读 MCP 服务、`guard` 启动带外强制中介 |
| `govern` | 治理态势与自愈：`status` 探针清单、`posture` 成熟度大盘、`report` 合规报告导出（markdown/html/json）、`fix` 差距自愈（`--gap`/`--tier` 定向修复，`--dry-run` 预览）、`circuit` 熔断状态/复位、`taint` 污点台账、`sbom` A-SBOM 生成/校验/导出、`trust` 可信签名者（list/add/remove）、`gateway` 多智能体边界网关 |
| `rules` | 规则引擎：查看、审计与验证项目声明式规则与体积预算 |
| `timeline` | 时序追踪：分析 run 事件与 git 提交，生成时序回放与 Mermaid 序列图 |
| `shadow-run` | 影子试跑：在隔离无头沙盒中试运行流水线或任务验证，防爆防污染 |
| `eval` | 行为评测：运行黄金用例集与 5 维效能评分卡，评估模型质量与技能触发准确度 |
| `optimize-skill` | 技能自优化：分析会话日志并提出技能正文调优建议，双臂比对防退化 |
| `run <script>` | 执行包内引擎脚本（`--list` 列出可用；评测记录用 `run agent-eval.mjs record`） |
| `hook <hook>` | 执行包内宿主 hook 适配器，支持 `list`/`check`/`status`/`test` 门禁测试与诊断（stdin 与参数透传） |
| `skills` | `skills lint` 准入检查；`skills audit` 分层/退火审计；`add-skill` / `remove-skill` 管理外部技能与 lockfile |
| `workspace` | `workspace init` / `status` / `dag`：多仓安装聚合与跨仓 DAG（`graph|run|status|resume`） |
| `platform` | `platform snapshot` / `status` / `serve`：跨仓控制面快照与本地 HTTP API |
| `new-host <name>` | 生成可安装的宿主插件（后续命令自动发现） |

完整选项与退出码见各命令 `--help`。

## 许可证

MIT。见 `LICENSE`。
