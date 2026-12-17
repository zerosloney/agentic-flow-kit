# 代码库架构治理与降熵演化进度表 (Refactoring Progress)

> 说明：本文件是 2026-12-07 重构收口的进度快照，测试计数与模块清单为当时基线；当前状态以 `npm test` 与 `docs/MODULE_MAP.md` 为准。

> 分支：`refactor/arch-governance`（已 Fast-Forward 合入 `main`）
> 基线：1952 tests, 1948 pass, 0 fail, 4 skipped | 4/4 repo checks pass
> 最终状态：2439 tests, 2433 pass, 0 fail, 6 skipped | 循环依赖 0 | 跨层违规 0 | src→templates 反向依赖 0 | 100% 通过

---

## 一、架构全景地图与分层规约

```
[Presentation / Entrypoints]
  bin/flow-kit.mjs -> src/cli/main.mjs, src/cli/args.mjs, src/cli/exit.mjs, src/tui/*
         │
         ▼
[Commands / Orchestration]
  src/commands/* (install, upgrade, doctor, gate, bundle, sbom, diff, etc.)
         │
         ▼
[Domain & Core Subsystems]
  src/install/*   : 安装管线、清单管理、基线三方合并、权限与 Hook 编译、派生工件
  src/rules/*     : 规则包模型、YAML/JSONC 解析、规则求值与插件系统
  src/models/*    : 模型角色解析、探测、已知模型表
  src/hosts/*     : 15 宿主适配能力注册表、外部宿主加载、宿主探测
  src/skills/*    : 技能包分发、校验与准入、评测线
  src/ci/*        : CI 门禁卡口流水线与工作流生成
  src/git/*       : 本地 git 状态、配置与钩子映射
  src/workflow/*  : 声明式多智能体 DAG 流水线、预置模板、自愈重规划、处方飞轮、工单路由与 Worktree 仲裁
  src/governance/*: 治理探针聚合、成熟度态势、差距自愈、多智能体防漂移网关、运行时熔断防御、A-SBOM 与供应链防投毒
         │
         ▼
[Kernel / Foundation]
  src/kernel/index.mjs : 散列摘要、脏树检测、三方合并
  src/install/version.mjs : 版本与引擎需求单源
  src/install/target.mjs : 目标路径与目录校验单源
  src/install/runtime-paths.mjs : 运行时模板与脚本路径单源
  src/kernel/is-object.mjs : 对象类型判定单源（消除 5 处重复定义）
  src/install/policy-diff.mjs : 升级策略面语义差分单源
  src/i18n.mjs : 国际化与翻译单源
```

---

## 二、架构熵与偏离清单 (Entropy Inventory)

| 编号 | 类别 | 现象与位置 | 治理动作 | 状态 |
|---|---|---|---|---|
| E-01 | 循环依赖 | `src/commands/install.mjs` ↔ `src/commands/bundle.mjs` | `bundle.mjs` 等改从 `src/install/version.mjs` 引入 `readKitVersion` | ✅ 已完成 (`e62ca67`) |
| E-02 | 循环依赖 | `src/rules/model.mjs` ↔ `src/rules/yaml.mjs` | 抽离 `src/rules/errors.mjs`，解耦 `RulesConfigError` | ✅ 已完成 (`e62ca67`) |
| E-03 | 工具重复 | `sha256` / `canonical` 重复出现在 5 个文件 | 归一至 `src/install/notary.mjs`，消除各处平行手写（后续新增模块仍有本地 `createHash` 副本，待收口） | ✅ 已完成 (`e62ca67`) |
| E-04 | 职责外溢 | 17 个命令从 `commands/install.mjs` 引入 `resolveTarget` | 提取 `src/install/target.mjs` 权威实现，迁移所有调用方 | ✅ 已完成 (`2acc10b`) |
| E-05 | 逻辑重复 | `requireManifest` 在 `diff.mjs`、`skills.mjs`、`flows.mjs` 重复 | 归一至 `src/install/manifest.mjs` 单源，迁移所有命令 | ✅ 已完成 (`2acc10b`) |
| E-06 | 逻辑重复 | `isObject` 校验在 5 个底层文件各自实现 | 新建 `src/kernel/is-object.mjs` 单源，迁移 5 处调用并由 `tests/kit-architecture.test.mjs` 锁定防回归 | ✅ 已完成 (`ec58350`, `a4bc6ab`) |
| E-07 | 内部重复 | `getFileLayer` 在 `src/install/arch-guard.mjs` 内重复定义两次 | 提升至模块作用域单一函数 | ✅ 已完成 (`e62ca67`) |
| E-08 | 模块内聚 | `rehashDerivedArtifacts` 滞留在 `install.mjs` | 迁移至 `src/install/derived.mjs` 领域模块 | ✅ 已完成 (`fad354c`) |
| E-09 | 防回归 | 仓库自身缺乏机器可执行的架构守卫测试 | 建立 `tests/kit-architecture.test.mjs` 自动化架构回归测试 | ✅ 已完成 (`566ebad`) |
| E-10 | 跨层倒灌 | `src/install/derived.mjs` 从 `commands/runtime.mjs` 引入路径（执行期新发现，曾误记为 E-06） | 提取 `src/install/runtime-paths.mjs` 单源，彻底消除跨层导入 | ✅ 已完成 (`566ebad`) |
| E-11 | 反向依赖 | `src/` 直接 import `templates/engine/.agents/scripts/*` 共 6 处（forge / board-port / execution-guardrails / faces），且架构守卫显式排除 `templates/**`，该边界此前无机器约束 | 权威实现上收至 `src/install/`，模板侧改薄转发；守卫新增「`src/` 禁止以静态 import / 动态 `import()` / `require()` 导入 `templates/`」 | ✅ 已完成 (`ba171d3`) |
| E-12 | 双源漂移 | 安装器源码与随包运行时模板存在 4 组平行实现：密钥规则、处方飞轮、只读角色契约、资产触碰判定（R5-1b 后运行时随包分发，双份实现无同步机制） | 分别收敛至 `src/install/secrets-guard.mjs`、`src/workflow/prescription-flywheel.mjs`、`src/governance/readonly-roles.cjs`（纯 CJS，兼容 Node 22.0–22.11 的 `require(esm)`）、`src/governance/probes/touches.mjs`；模板侧 re-export，导出面不变 | ✅ 已完成 (`ba171d3`, `f3583d1`) |
| E-13 | 上帝模块 | `commands/workflow.mjs` 3726 行（单函数 2576 行 / 17 个 case）；`workflow/dag-engine.mjs` 2045 行（单类 1400 行）；`governance/probes.mjs` 1562 行（单表 988 行） | 按领域拆为 `commands/workflow/`（10 文件）、`workflow/dag/`（7 文件）、`governance/probes/`（12 文件）；入口文件保留并 re-export 全部原导出，消费者零改动 | ✅ 已完成 (`53fb54d`, `f3583d1`) |
| E-14 | 层倒灌 | `hosts/external.mjs` 为取 4 行的 `isObject` 而依赖 `install` 层 | `isObject` 归位 `src/kernel/is-object.mjs`（零依赖叶子层）；守卫新增「`hosts` 不得依赖 `install`」 | ✅ 已完成 (`a4bc6ab`) |
| E-15 | 入口耦合 | `cli/main.mjs` 静态 import 全部 28 个命令模块，任何短命令（`--version` / `help` / `hook`）都要解析 DAG 引擎与治理探针，静态可达图 139 个模块 | 命令表 + 无插值静态字符串 `import()` 懒加载；`KIT_ROOT` 改取零依赖的 `runtime-paths.mjs`；静态图降至 10 个模块。守卫仍可见全部 34 条 `cli → commands` 边 | ✅ 已完成 (`a4bc6ab`) |
| E-16 | 逻辑重复 | `KIT_ROOT` 包根路径在 `install/{runtime-paths,plan,mcp}.mjs`、`commands/new-host.mjs`、`models/resolve.mjs`、`rules/load.mjs` 6 处各自计算 | 收敛至唯一单源 `src/install/runtime-paths.mjs`（`plan` / `mcp` / `new-host` 保留 re-export），并由 `tests/kit-architecture.test.mjs` 锁死防分裂 | ✅ 已完成 (`d2b3c75`) |

---

## 三、治理批次与推进记录

### Batch 1: 消除循环依赖与工具函数归一 (`e62ca67`)
- [x] 解除 Cycle 1 (`install.mjs` ↔ `bundle.mjs`)
- [x] 解除 Cycle 2 (`model.mjs` ↔ `yaml.mjs`)
- [x] 归一 `sha256` 与 `canonical`，消除 4 处手写副本
- [x] 消除 `arch-guard.mjs` 内的重复 `getFileLayer`
- [x] 验证循环依赖数从 2 降为 0
- [x] 全量验证与独立提交

### Batch 2: 目标路径解析解耦与 Manifest 统一 (`2acc10b`)
- [x] 新建 `src/install/target.mjs`
- [x] 迁移 18 个模块的 `resolveTarget` 调用，消除 `policy.mjs` 的重复定义
- [x] 在 `src/install/manifest.mjs` 增加 `requireManifest`，迁移 9 处手写校验
- [x] 全量验证与独立提交

### Batch 3: 派生工件生命周期内聚 (`fad354c`)
- [x] 将 `rehashDerivedArtifacts` / `generateDerivedArtifacts` 迁移入 `src/install/derived.mjs`
- [x] 在 `install.mjs` 保持别名导出以兼容历史测试与外部导入方
- [x] 全量验证与独立提交

### Batch 4: 架构分层守卫与防回归机制 (`566ebad`, `3308350`)
- [x] 提取 `src/install/runtime-paths.mjs`，消除 `install` 对 `commands` 的唯一跨层依赖
- [x] 建立 `tests/kit-architecture.test.mjs` 自动化架构回归测试
- [x] 保证 `agentic-flow-kit/kernel` 外部契约 4 函数精确锁定不变
- [x] 确保测试集成入 `npm test`，常态化防循环与防跨层
- [x] 全量验证与独立提交

### Batch 5: 全量套件端到端验证与主干合流 (`main`)
- [x] 运行全量测试套件 `npm test`：1955 项测试（1951 通过，0 失败，4 跳过）
- [x] 运行工程检查套件：`check:i18n` (147 文件)、`lint:templates` (5 矩阵)、`policy:check` (46 机制)、`devcontainer:check` (9 栈) 全部通过
- [x] Fast-Forward 合入 `main` 分支并清理临时 worktree
- [x] 更新 ADR 与架构治理总报告工件

### Batch 6: 工作流全生命周期与治理套件增强（Native CLI、技能面与文档面）
- [x] 新增 `flow-kit workflow` / `flow-kit pipeline` 首选 CLI 入口（status / check / build）
- [x] 扩展 `flow-kit workflow` / `pipeline` P0 子命令：`board`（实时看板探活与拉起）与 `archive`（终态文档批量安全归档）
- [x] 强化 `archive-sweep.mjs` 空仓库与 Git 缺失边界容错（`loadLastTouch` try-catch 保护）
- [x] 新增 `templates/engine/.agents/skills/workflow/SKILL.md` 权威技能契约与英文覆盖
- [x] 联动对齐 `workflow-closeout` 与 `wiki` 技能，推荐一等 CLI 命令
- [x] 全面更新工程文档与脚手架指南（`README.md`、`docs/AI_NATIVE_ENGINE_HANDBOOK.md`、`docs/handbook.html`、`templates/scaffold/workflow/README.md`）
- [x] 补充 `tests/skills.test.mjs` 与 `tests/en.test.mjs` 端到端回归断言
- [x] 新增 `flow-kit workflow new`（别名 `init-task` / `create`）P1 任务创建脚手架：
  - 自动化受限 frontmatter 结构与日期、模块自动发现
  - 强制纯英文连字符命名（kebab-case）格式校验
  - 智能定级路由（L0/L1 默认 plan + `--lite` 3 节版，L2/L3 默认 intent）
  - 支持 `--type`（plan/intent/spec/incident）、`--dry-run`、`--force`、`--json`
- [x] 新增 `flow-kit pipeline step / next / start / abort / watchdog` P2 流水线单步步进与看门狗守卫：
  - `step`（别名 `next`）：单步推进状态机至下一阶段边界或携带参数断点续跑，支持 `--delegated`、`--gate`、`--retry`
  - `start`：基于需求描述原文启动并初始化新流水线 Run，支持 `--hint` 与 `--step`
  - `abort`：安全放弃在途 Run，并将已批准关联文档置为放弃态（superseded/cancelled）
  - `watchdog`：看门狗健康巡检，检测门禁死循环震荡、心跳超时与停机信号，支持 `--strict` 与 `--circuit-break` 紧急原子熔断
  - `workflow` 与 `pipeline` 全子命令双向对称支持，提供中英双语帮助与 `--json` 机器可读输出
- [x] 新增 `flow-kit workflow scope / diff-scope` 与 `flow-kit pipeline scope` P3 改动范围与语义沙箱护栏：
  - 自动定位活跃 Plan（按 `workflow-enums` 的 `doc.status.active`：`draft` / `approved`）或显式指定 Plan
  - 对账 Plan 声明的改动面白名单（`Scope` / `Changes` / `Tasks` / `Verification`）与实际 git diff 变更集
  - 自动挂接 AST 静态分析（`verifySemanticSandbox`）检测导出面与受冻结符号篡改
  - 综合计算爆炸半径风险等级（`LOW` / `MEDIUM` / `HIGH` / `CRITICAL`）
  - 支持 `--base <sha>`、`--staged`、`--strict` 门禁阻断与 `--json` 结构化输出
- [x] 新增 `flow-kit workflow test-impact / impact-tests / test-target` 与 `flow-kit pipeline test-impact` P4 智能选测与动态测试路由：
  - 智能输入源解析：支持显式 `--files`、Plan 声明范围（`--plan`）、Git diff（工作区、`--staged`、`--base`），并在工作区干净时自动定位在途活跃 Plan 前置预测
  - 多语言 AST 与正则依赖图谱追溯（JS/TS/Go/Python），精准计算受波及的单测与集成测试文件
  - 计算测试过滤加速比（`acceleration`），核心基建或未映射文件变更时安全回退全量测试
  - 一键执行（`--run`）智能适配项目单测执行器（`node --test`、`pytest`、`go test`、`npm test`）
  - 支持 `--strict` 安全兜底阻断与 `--json` 拓扑机器可读输出
- [x] 新增 `flow-kit workflow handoff / card / sheet` 与 `flow-kit pipeline handoff` P5 上下文收敛与任务交接卡片：
  - 自动状态与范围萃取：自动定位在途活跃 Plan（或 `--plan`），提取背景目标、未完成 Checklist（待办）、已完成项，并整合 Git 状态获取变动文件清单（Touch-Set）
  - 信息安全污点扫描：多层级敏感词与指令注入扫描（Secret Leaks、Injection Directives），支持 `--strict` 阻断退出（exit 1，`CONTEXT_TAINTED`）
  - 结构化交接卡片生成：在 `workflow/handoffs/` 生成携带严谨 YAML frontmatter 的标准化 Markdown 卡片（包含任务背景、核心约束、已完成/待办事项、变动文件清单与下任会话恢复启动指令）
  - 支持 `handoff list` 列表查看、`handoff show` 详情展示、`--dry-run` 终端预览与 `--json` 结构化输出

### Batch 7: 系统性架构降熵第二期——双源收口、上帝模块拆解、入口懒加载与执行面审计 (`cdd9304`..`6d09665`)

- [x] 文档同步 + 8 个底层模块进程内单测（`tests/core-modules-unit.test.mjs`，48 用例，行覆盖 81%–100%）
- [x] E-11 / E-12：`src → templates` 反向依赖归零；密钥规则 / 处方飞轮 / 只读角色契约收敛单源（`ba171d3`、`6d09665`）
- [x] E-13：拆解 `commands/workflow.mjs`（3726 → 124）、`workflow/dag-engine.mjs`（2045 → 1213）、`governance/probes.mjs`（1562 → 487）；`probes/touches.mjs` 作为资产触碰判定单源（`53fb54d`、`f3583d1`）
- [x] E-14 / E-15 / E-16：`isObject` 归位 kernel、`hosts → install` 层倒灌归零；CLI 命令分派改懒加载，静态可达图 139 → 9（`a4bc6ab`）；`KIT_ROOT` 6 处重复计算收敛至 `install/runtime-paths.mjs` 单源并加架构守卫（`d2b3c75`）
- [x] `DagEngine._executeNode`（381 行、15 个状态属性）与调度状态深度耦合，判定为正确边界**不再拆分**；`static load` 与 `_attemptSelfHealing` 已抽为 `dag/engine-load.mjs` / `dag/self-healing-step.mjs`
- [x] 引擎判据下沉与 CI 边界修复：下沉 `check-ledger-invariant` 与 `verify` 纯函数核心至 `ledger-invariant-core.mjs` / `verify-core.mjs` 并补 27 个进程内单测（`bfd859f`）；修复 CI 根提交下 `check-lane-surface` 空树基准与 DAG 沙箱测试路径（`e4d64c4`）
- [x] 全量验证：`npm test` 2439 用例 / 2433 通过 / 0 失败 / 6 跳过；`coverage-gate`（`origin/main` 口径）ok=true，变更文件行覆盖 69.3%–100%；`check:i18n` / `lint:templates` / `policy:check` / `changelog --check` / `devcontainer:check` 全部通过；`mutate-sample` 19 个变异体全杀

**执行面审计（阶段 4，结论：CLI 主体不再强拆）**

- `shell: true` 共 7 处，逐处核实均为「设计上就要执行命令串」的场景，非疏忽：`workflow/scope.mjs`（仅 win32 分支，POSIX 走 `shell:false` + 数组参数）、`workflow/agent-executor.mjs`（`cmd:` 规格整串执行：输入仅操作者 argv，与 `rules/run-tree.mjs` 同信任档）、`workflow/agent-executor.mjs`（claude/codex 的 win32 分支：PATH 解析 .cmd shim，定长 argv 经 `quoteCommandArg` 拼整串，POSIX 保持数组 + `shell:false`）、`rules/run-tree.mjs`（`command` 规则的进程树执行器）、`install/execution-guardrails.mjs`（`safeExec`，前置 `validateExecutionSafety` 拦截）、`skills/eval-harness.mjs`（评测用例 `command` 字符串）、`workflow/dag/exec.mjs`（DAG `run-script`，带超时与进程组击杀）。**不改。**
- 单行空 `catch {}` 共 56 处：19 处带解释注释；其余为「枚举/扫描循环内逐项容错」（A-SBOM 收集、供应链扫描、审计日志逐行解析），单项读不了跳过而不中断整体。安全关键文件内的 20 处逐一核实 fail-closed：`supply-chain.mjs` 的 `trusted` / `signatureValid` 初始值为 `false`，验签异常不会被当成可信；`install/atomic.mjs` 的内层空 `catch` 仅吞「清理 tmp 失败」，原始 `err` 照常上抛。**不改。**
- 引擎模板脚本 ≥ 800 行共 13 个（最大 `pipeline-run.mjs` 3696 行）：原 11 个已有进程内直接 import 的测试，其余 2 个（`verify.mjs` / `check-ledger-invariant.mjs`）已在 `bfd859f` 将无副作用纯判据核心下沉为 `verify-core.mjs` 与 `ledger-invariant-core.mjs` 并补进程内单测；这些脚本的 CLI 取证主体随包分发并在目标项目运行，符合 ROADMAP §12「不为了覆盖率重写已验证的引擎脚本」原则，**CLI 主体不再拆分。**

**评估后不做的项（附依据，避免重复评估）**

- `src/cli/args.mjs` 双模旗标声明式化：`isBooleanFlag` 的硬编码分支是单遍解析的根本约束——扫描到 `--run` 时尚未看到其后的子命令 token，必须靠「命令 token 是否已出现」消歧。改为命令级声明需重写为两遍解析并改动 44 个命令的旗标声明，且无测试直接 pin 该函数（行为契约仅由 167 个 spawn 测试间接覆盖）。属 STOP 线 #1/#2，收益为整洁而非修缺陷。
- 完整 `src/foundation/` 迁移：6 个基础原语 fan-in 合计 67 处，分布于 commands / workflow / ci / governance / tui / tools / tests；而真实的跨层倒灌仅 3 条轻量边（`render → install` 是读单源常量，方向正确）。已用最小改动消除其中唯一真正的坏味道（E-14）。
