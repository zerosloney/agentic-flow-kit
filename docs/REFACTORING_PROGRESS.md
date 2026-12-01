# 代码库架构治理与降熵演化进度表 (Refactoring Progress)

> 分支：`refactor/arch-governance`（已 Fast-Forward 合入 `main`）
> 基线：1952 tests, 1948 pass, 0 fail, 4 skipped | 4/4 repo checks pass
> 最终状态：1955 tests, 1951 pass, 0 fail, 4 skipped | 循环依赖 0 | 跨层违规 0 | 100% 通过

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
  src/hosts/*     : 14 宿主适配能力注册表、外部宿主加载、宿主探测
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
  src/install/is-object.mjs : 对象类型判定单源（消除 5 处重复定义）
  src/install/policy-diff.mjs : 升级策略面语义差分单源
  src/i18n.mjs : 国际化与翻译单源
```

---

## 二、架构熵与偏离清单 (Entropy Inventory)

| 编号 | 类别 | 现象与位置 | 治理动作 | 状态 |
|---|---|---|---|---|
| E-01 | 循环依赖 | `src/commands/install.mjs` ↔ `src/commands/bundle.mjs` | `bundle.mjs` 等改从 `src/install/version.mjs` 引入 `readKitVersion` | ✅ 已完成 (`e62ca67`) |
| E-02 | 循环依赖 | `src/rules/model.mjs` ↔ `src/rules/yaml.mjs` | 抽离 `src/rules/errors.mjs`，解耦 `RulesConfigError` | ✅ 已完成 (`e62ca67`) |
| E-03 | 工具重复 | `sha256` / `canonical` 重复出现在 5 个文件 | 归一至 `src/install/notary.mjs`，消除各处平行手写 | ✅ 已完成 (`e62ca67`) |
| E-04 | 职责外溢 | 17 个命令从 `commands/install.mjs` 引入 `resolveTarget` | 提取 `src/install/target.mjs` 权威实现，迁移所有调用方 | ✅ 已完成 (`2acc10b`) |
| E-05 | 逻辑重复 | `requireManifest` 在 `diff.mjs`、`skills.mjs`、`flows.mjs` 重复 | 归一至 `src/install/manifest.mjs` 单源，迁移所有命令 | ✅ 已完成 (`2acc10b`) |
| E-06 | 逻辑重复 | `isObject` 校验在 5 个底层文件各自实现 | 新建 `src/install/is-object.mjs` 单源，迁移 5 处调用并由 `tests/kit-architecture.test.mjs` 锁定防回归 | ✅ 已完成 (`ec58350`) |
| E-07 | 内部重复 | `getFileLayer` 在 `src/install/arch-guard.mjs` 内重复定义两次 | 提升至模块作用域单一函数 | ✅ 已完成 (`e62ca67`) |
| E-08 | 模块内聚 | `rehashDerivedArtifacts` 滞留在 `install.mjs` | 迁移至 `src/install/derived.mjs` 领域模块 | ✅ 已完成 (`fad354c`) |
| E-09 | 防回归 | 仓库自身缺乏机器可执行的架构守卫测试 | 建立 `tests/kit-architecture.test.mjs` 自动化架构回归测试 | ✅ 已完成 (`566ebad`) |
| E-10 | 跨层倒灌 | `src/install/derived.mjs` 从 `commands/runtime.mjs` 引入路径（执行期新发现，曾误记为 E-06） | 提取 `src/install/runtime-paths.mjs` 单源，彻底消除跨层导入 | ✅ 已完成 (`566ebad`) |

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
- [x] 全面更新工程文档与脚手架指南（`README.md`、`docs/AI_NATIVE_ENGINE_HANDBOOK.md`、`docs/AI_NATIVE_ENGINE_HANDBOOK.html`、`templates/scaffold/workflow/README.md`）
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
  - 自动定位活跃 Plan（按 implementing > in_progress > approved > review 优先级排序）或显式指定 Plan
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
