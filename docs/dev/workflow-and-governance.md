# 工作流执行面、DAG 与治理参考

本文件承接 `CLAUDE.md` 中工作流执行面、DAG 引擎、治理命令与运行时防御的详细设计，按需查阅。

## 工作流执行面收敛指南

引擎目前提供 4 套执行/编排入口，定位与状态存储互相正交，日常使用按下表选择（同一任务不得混用手动阶段流与单仓自动状态机）：

| 执行面 | 推荐入口 | 适用场景 | 状态与产物落点 | 与其他面的关系 |
|---|---|---|---|---|
| **手动阶段流（默认主推）** | `new-task` + `stages` 提示词流（辅助：`flow-kit workflow check/new/scope/handoff`） | 日常交互式 L0–L3 开发、人类对话确认驱动、多步探索与架构决策 | `workflow/{intents,specs,plans,incidents}/` + `.agents/confirmations.d/` | 与单仓自动状态机**二选一、禁混用** |
| **单仓自动状态机** | `flow-kit pipeline start / step`（底层：`flow-kit run pipeline-run.mjs`） | 需要停机点分流（工单 / 人件门 / `onFail` 重试）的单任务自动推进 | `workflow/tasks/<task>/` | 与手动阶段流隔离，不混读活跃目录 |
| **声明式多智能体 DAG** | `flow-kit workflow dag` / `compile` | 多节点并行 Fork/Join、隔离 Worktree 三方仲裁、跨宿主 IR 编译（Claude/ZCode/DSH） | `.agents/cache/dag-runs/<run-id>.json` + `.agents/cache/dag-worktrees/` | 可通过 `dag-ci-bridge` 聚合到 CI 摘要 |
| **L2 混合运行时** | `flow-kit runtime run / status / trace / list` | 由引擎接管宏循环、代码符号索引、多命令/影响面选测验证、Guard Gateway 配额与单步审计轨迹归因（并联动 `flow-kit hud` 看板），单步推理交给宿主 CLI | `.agents/cache/runtime/` + `.agents/usage.jsonl` + `.agents/mcp-audit.jsonl` | 底层调度 `agent-executor`，共享 Guard Gateway |

## 治理与供应链命令

安装管线之外，`src/cli/main.mjs` 还分派了以下命令（用法目录见 `flow-kit --help`）：

| 命令 | 实现 | 作用 |
|---|---|---|
| `policy <link\|check\|sync>` | `src/commands/policy.mjs` | 策略即代码：校验 / 关联 / 同步策略面（机制登记、预算上限、枚举引用） |
| `bundle <pack\|inspect\|verify\|unpack>` | `src/commands/bundle.mjs` | 把模板、语言包与外部宿主清单打成可校验的分发包，并支持检视、校验、解包 |
| `sbom <export\|verify>` | `src/commands/sbom.mjs` | SBOM 导出与校验（支持签名 / 验签） |
| `delivery <attest\|verify\|record\|promote\|rollback\|observe\|status\|check>` | `src/commands/delivery.mjs`、`src/install/delivery-attest.mjs`、`src/install/delivery-record.mjs`、`src/install/delivery-observe.mjs`、`src/install/delivery-check.mjs` | 交付证明、制品晋升/部署记录与运行反馈：绑定 subject、证据包、制品与可选安装证明；record/promote/rollback 使用追加台账，Production 必须审批；observe/status 聚合健康状态并输出 advisory 回滚建议；check 提供只读健康门禁与 stale 检查；支持 `sign delivery` / `verify-sig delivery` |
| `adopt-ci` | `src/commands/adopt-ci.mjs`、`src/install/ci-adopt.mjs` | 接管已有 CI：按平台提取引擎门禁托管块，保留用户内容；upgrade 更新块，uninstall 只剥离块 |
| `keygen` / `sign` / `verify-sig` | `src/commands/notary.mjs`、`src/install/notary.mjs` | 公证与数字签名：生成密钥、对 attestation / sbom / delivery 工件签名、验签 |
| `handoff <create\|verify\|list>` | `src/commands/handoff.mjs`、`src/install/handoff.mjs` | 多智能体接力：生成 / 验签 / 列出接力信封；验签时做上下文防污染扫描与工件路径核验 |
| `mcp <audit\|check-call\|policy\|stats\|serve\|guard>` | `src/commands/mcp.mjs`、`src/install/mcp-gateway.mjs`、`src/governance/guard-mcp.mjs` | MCP 网关的角色权限：审计调用、按角色判定单次调用、查看策略、统计；`serve` 提供内置只读工作流服务端；`guard` 提供写 / 命令 / 提交带外中介 |
| `metrics <report\|export\|check>` | `src/commands/metrics.mjs`、`src/install/metrics.mjs` | AI-DORA 指标：报告 / OpenTelemetry 导出 / 阈值检查 |
| `arch <init\|check\|graph>` | `src/commands/arch.mjs`、`src/install/arch-guard.mjs` | 架构守卫：按预设初始化、检查边界违规、输出依赖图 |
| `sandbox <inspect\|init\|route\|exec\|enter>` | `src/commands/sandbox.mjs`、`src/install/sandbox.mjs` | 沙箱：检视引擎与策略现状、初始化策略、按指令高危等级路由、在沙箱内执行、`enter` 提供硬化交互会话入口 |
| `gate [check\|badge\|init-ci]` | `src/commands/gate.mjs`、`src/ci/gate.mjs` | 门禁卡口：按变更集跑检查、生成徽章、生成 CI 工作流；`ci` 是同一处理器的别名（`flow-kit ci init` 等价 `gate init-ci`） |
| `hud` | `src/commands/hud.mjs`、`src/tui/hud.mjs` | 项目看板快照（含 runtime 单步 Guard 轨迹归因）；`--watch` 实时刷新，`--json` 结构化输出 |
| `workflow <check\|build\|status\|board\|archive\|new\|import\|compile\|journal\|conformance\|bridge\|verify-plan\|schedule\|approvals\|step\|next\|start\|abort\|watchdog\|scope\|diff-scope\|test-impact\|impact-tests\|handoff\|dag\|ticket\|heal\|worktree>` | `src/commands/workflow.mjs`、`src/workflow/*` | 工作流文档与 pipeline 状态机的一等入口；`pipeline` 是同一处理器的别名，`dag` / `ticket` / `heal` / `worktree` 子命令驱动多智能体执行层 |
| `govern [status\|posture\|report\|fix\|circuit\|taint\|sbom\|trust\|gateway]` | `src/commands/govern.mjs`、`src/governance/*` | 治理态势：11 探针聚合、成熟度定级、差距自愈、运行时熔断与污染台账、A-SBOM 与供应链信任库 |

### L1 门禁语义契约（kit CI，BACKLOG #83）

L1 关单语义的「文档逐字声明 ↔ 机器判据 ↔ 负例测试」绑定单源在 `templates/engine/.agents/config/l1-gate-contracts.json`（随安装交付目标项目），fail-loud 解析器 `templates/engine/.agents/scripts/l1-gate-contracts.mjs`；kit CI 用 `npm run gate-contracts:check`（`tools/gate-contracts-check.mjs`）跑六项校验：

1. **结构**：契约表经解析器校验（schema / 重复 id / 字段闭集 / messageExemptions 登记）。
2. **判据**：每条 `judge` 的「脚本名.符号」须在交付 scripts/hooks 真实导出（复用 `policy.mjs scriptExports`，与机制台账符号校验同源）。
3. **文本锚**：每条 docRef.excerpt 在目标文档逐字存在（zh 基准 `templates/engine/`，en 走 `locales/en/overrides/` 同路径）；文本或判据任一侧单独改动即红。
4. **负例**：每条 negTest 的 kit 测试文件存在且用例名携带条款 id（先红后绿证据不缺位）。
5. **反向覆盖**（批 2 起硬拦）：4 个 L1 执法脚本（stage-gates / confirm-doc / closeout / check-confirm-order）的拒绝文案须携带条款 id，或在契约表 `messageExemptions` 按语义族登记豁免（每条带 reason 点名判据所在或缺口登记；新语义应立条款而非扩豁免）。
6. **矩阵渲染零漂移**（批 3）：`docs/workflow-contract-matrix.md` 的机器渲染区（`gate-contract-matrix.mjs` 渲染，标记对包裹）与契约表逐块比对；`--write-matrix` 用渲染结果再生，手改渲染区即 CI 红。

目标项目不自动跑本检查（无 kit docs 树）；改门禁文本或判据须同笔更新契约表，禁止在消费方再抄条款字面量。历轮盲评同族漂移（#56–63、C01–C18）由此转为 CI 可见阻断；契约锚定过程发现的文本-判据偏差登记 `BACKLOG #84` 待裁决。

## 工作流引擎（src/workflow/）

`flow-kit workflow` 与 `flow-kit pipeline` 由 `src/cli/main.mjs` 分派到同一个 `workflowCommand`（`src/commands/workflow.mjs`），两者子命令完全对称：文档面 `check` / `build` / `status` / `board` / `archive` / `new`，状态机面 `step` / `next` / `start` / `abort` / `watchdog`，护栏面 `scope` / `diff-scope` / `test-impact` / `impact-tests` / `handoff`，扩展面 `import` / `compile` / `journal` / `conformance` / `bridge` / `verify-plan` / `schedule` / `approvals`；`dag` / `ticket` / `heal` / `worktree` 进一步驱动 `src/workflow/` 下的多智能体执行层。

- `dag-engine.mjs`：声明式 DAG 引擎门面，负责拓扑解析 / 快照持久化 / 运行入口的统一导出；实现拆在 `dag/` 子模块——`guards.mjs`（契约与边界守卫）、`node-execution.mjs`（节点执行与交接）、`scheduler.mjs`（并发受控 Fork / Join 调度）、`default-executor.mjs`（默认执行器）、`approval.mjs`（人工审批）、`budget.mjs`（时长 / Token / 费用账本与降级熔断）、`conditions.mjs`（条件分支）、`fan-out.mjs`（动态扇出）、`write-scope.mjs`（写集冲突检测）、`test-impact.mjs`（测试影响面分析）。与 `src/governance/agent-gateway.mjs` 咬合做契约、交接、沙箱边界与异构双审校验；运行快照持久化到 `.agents/cache/dag-runs/<run-id>.json` 并支持断点续跑，拓扑可渲染为 ASCII / Mermaid。
- `dag-presets.mjs`：内置 `feature-delivery`、`parallel-refactor`、`security-audit`、`bugfix-self-heal`、`approved-delivery`、`smart-delivery` 六套预置模板，`dag init` 默认落盘到 `.agents/pipelines/dag-<name>.json`，并可一并写入默认 agent 契约。
- `dag-ci-bridge.mjs`：聚合指定或最新 DAG Run 的运行、工单、自愈与 Worktree 合并事实，产出面向 CI 门禁的裁决报告与 GitHub / GitLab Step Summary；`src/ci/gate.mjs` 仅在存在 DAG 运行记录时追加该摘要段。
- `self-healing.mjs`：故障签名分类（语法 / 类型、断言 / 测试、Lint、网关越界等）、振荡死循环拦截（节点最大自愈深度、流水线总预算、哈希指纹）与诊断修复子图动态注入，验证后缝合回原流水线；自愈记录写 `.agents/cache/dag-runs/<run-id>/self-healing/`。
- `prescription-flywheel.mjs`：跨运行处方飞轮。处方库固定为 `.agents/notes/prescriptions.json`（兼容读取旧的 `.agents/prescriptions.jsonl`），按时间衰减置信度匹配失败处方，`syncDagRunsToPrescriptions` 把历史 Run 沉淀为可复用处方。
- `ticket-router.mjs`：工单协议与按角色视角（coder / tester / reviewer / governor）的上下文蒸馏路由；先做 ANSI 清理、凭证脱敏、日志压缩与字符预算截断，再定向投影上游工单，避免把全量上下文灌给执行节点。
- `worktree-arbiter.mjs`：为并行节点在 `.agents/cache/dag-worktrees/` 创建隔离 Worktree 沙箱，按 `fail-fast` / `ours` / `theirs` 策略做三方合并仲裁，输出合并结果并按策略清理。
- `ir.mjs`：宿主无关的工作流 IR 校验与特性提取：`validateWorkflow` 复用 DAG 的图 / 依赖 / 扇出 / 预算 / 路径校验，`workflowFeatures` / `missingWorkflowFeatures` / `assertWorkflowSupported` 驱动宿主编译能力协商。
- `run-journal.mjs`：工作流运行日志：Run 建档、状态迁移、事件哈希链、工件与证据登记的单一入口，支持导入 DAG Run，并带运行锁与事件回放。
- `native-bridge.mjs`：宿主原生运行结果桥：把各宿主原生工作流产物（zcode / claude / dsh 等）归一化为统一运行记录并导入 journal。
- `host-run-adapter.mjs`：宿主运行适配器基类：以 journal 为后端提供 status / record / event / artifact / evidence / cancel，`PortableDagRunAdapter` 额外支持导入便携 DAG Run。
- `approval-workbench.mjs`：审批工作台：列出待审批节点、生成审批包，并按批准 / 拒绝决策恢复 DAG Run、写入 journal 事件。
- `capability-matrix.mjs`：工作流能力矩阵：按 IR 所需特性逐宿主比对注册表能力与编译器支持，输出缺失特性与 portable-dag 回退建议。
- `conformance.mjs`：编译器一致性验收：在各宿主编译器上编译同一 IR，并在 `node:vm` 沙箱执行产物核验可运行性与行为一致。
- `scheduling-policy.mjs`：节点调度策略：按成本 / 时延 / 均衡目标与模型档位估算 Token、费用与时长，并对受保护角色施加策略约束。
- `verification-planner.mjs`：验证计划器：按变更文件推断 L0–L3 风险等级；必跑测试使用全量命令，TIA 仅作为额外建议并生成验证步骤。
- `workspace-dag.mjs`：跨仓工作区 DAG：解析 workspace 多仓定义、按仓调度子 Run、渲染拓扑，运行快照写 `.flow-kit/workspace-runs/`。
- `control-plane.mjs`：跨仓控制面聚合：把 workspace、各仓 DAG Run、事件与审批投影为只读快照，供本地 API 与 TUI 使用。
- `control-plane-server.mjs`：本地控制面 HTTP 服务：token 校验与快照 / 运行 / 事件 / 审批只读端点，默认端口 8934。
- `compilers/`：宿主动态工作流编译器目录：`index.mjs` 注册表、`common.mjs` 公共原语，以及 `zcode.mjs`（TS / `dwf.ts`）、`claude.mjs`（JS）、`dsh.mjs`（JSON）三个编译器。
- `kernel/workflow-features.mjs`：`WORKFLOW_FEATURES` 特性枚举的单一来源，供 IR、宿主 schema 与能力矩阵共用（schema 对拍测试锁定一致）。

## 治理与运行时防御（src/governance/）

`flow-kit govern`（`src/commands/govern.mjs`）是这些模块的装配点：`status` / `posture` 走探针与态势，`report` 导出合规报告，`fix` 自愈差距，`circuit` / `taint` 管理运行时防线，`sbom` / `trust` 管理供应链，`gateway` 管理多智能体网关。

- `probes.mjs`：按固定顺序聚合 11 个治理探针（arch、skills、mcp、sandbox、notary、policy、metrics、secrets、runtime、sbom、gateway），支持按 `changedFiles` 跳过未触达探针，统一输出 pass / warn / fail 结果；`govern`、`gate` 与 `doctor` 共用同一实现。
- `posture.mjs`：把探针结果换算为 L1–L4 成熟度、四维雷达、差距分析与治理保障级别（configured / validated / enforced / evidenced），并渲染终端 / Markdown / HTML 报告；L3 要求执法接线，L4 还要求持续证据，配置存在不能直接抬级。
- `fixer.mjs`：按 gap id 或目标等级创建或同步治理脚手架（`--dry-run` 预览，`--force` 覆盖），覆盖架构配置、密钥、MCP、沙箱与运行时防线等缺口；结果显式标记 `complianceClaim:false`，`--strict` 在未形成强制/证据链时仍失败。
- `agent-gateway.mjs`：多智能体防漂移网关。契约固定为 `.agents/config/agent-contracts.json`，审计流写 `.agents/runtime/agent-gateway-audit.jsonl`；覆盖契约配置校验、交接验证、只读角色双门拦截、异构模型双审与工作区边界审计。
- `runtime-defense.mjs`：运行时污染追踪与熔断防御。配置、污染台账与熔断状态分别落在 `.agents/config/runtime-defense.json`、`.agents/runtime/taint-ledger.json`、`.agents/runtime/circuit-state.json`；对注入模式、污染汇点与出站策略做阻断裁决。
- `sbom.mjs`：A-SBOM（AI Software Bill of Materials），schema 为 `flow-kit-asbom/v1`，落盘 `.agents/sbom/a-sbom.json`，覆盖 prompt-rule、skill、mcp-service、model-role 等组件，并提供完整性校验与导出。
- `supply-chain.mjs`：技能供应链防投毒。可信签名者库固定为 `.agents/config/trust-store.json`，内置指令覆盖、系统提示泄露、隐蔽外传、破坏性命令、凭证窃取等投毒模式检测，并结合验签与 A-SBOM 完整性做供应链审计。签名、信任库、轮换、撤销与泄露应急见 `docs/signing-trust-runbook.md`。
