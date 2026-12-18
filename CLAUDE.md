# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

`agentic-flow-kit` 是一个 Node.js ≥ 22、ESM、零运行时依赖的安装器 CLI（包入口 `bin/flow-kit.mjs`，bin 名 `flow-kit`）。它把 AI-Native 工作流引擎（`.agents/`）、git 门禁、宿主适配层和 `wiki`/`workflow` 脚手架生成到 `--target` 目标项目，按 `src/hosts/registry.mjs` 单源支持 15 个宿主；支持 `zh-CN`（默认）与 `en` 双语。

测试、发版与基本开发约定见 `AGENTS.md`；模块分布与 30 分钟上手路径见 `docs/MODULE_MAP.md`。

## 常用命令

```bash
node bin/flow-kit.mjs --help
node bin/flow-kit.mjs install --agent claude --stack node --target <tmp>
node bin/flow-kit.mjs install --agent claude --stack node --guard-mcp --guard-role coder --guard-strict --target <tmp>
node bin/flow-kit.mjs upgrade --target <tmp> --explain-policy --dry-run
node bin/flow-kit.mjs doctor --target <tmp> --matrix           # host × 保证矩阵（--json 可机读）
node bin/flow-kit.mjs sandbox enter --target <tmp> --dry-run sh # 硬化容器会话入口
node bin/flow-kit.mjs evolve --target <tmp> --propose --json    # 周常离线演进报告/提案
node bin/flow-kit.mjs runtime run --goal "..." --executor claude --verification "npm test" --verify-plan .agents/config/verify-plan.json --guard-max-calls 40 --code-index auto --target <tmp>
node bin/flow-kit.mjs runtime list --stats --json --target <tmp>
node bin/flow-kit.mjs run --list
node bin/flow-kit.mjs hook --list
```

仓库维护与校验工具：

```bash
npm run lint:templates                  # CI：frontmatter / closure / directives / i18n / 渲染矩阵
npm run module-map:check                # CI：docs/MODULE_MAP.md 与 import 图零漂移（改 import 后跑 --write）
npm run policy:check                    # CI：策略面双向核对与 effective-policy 零漂移
npm run gate-contracts:check            # CI：L1 门禁语义契约三向核对 + 反向覆盖硬拦 + 契约矩阵零漂移
npm run check:i18n                      # CI：en 覆盖缺失/过期/孤儿检查
node tools/make-en-host-overrides.mjs   # 同步生成 en 宿主覆盖
node tools/new-host.mjs myhost [--hooks] [--permissions] [--mcp claude|opencode]
```

## 工作流执行面速查（收敛口径）

| 执行面 | 推荐入口 | 主推场景与状态落点 | 约束 |
|---|---|---|---|
| **手动阶段流（默认主推）** | `new-task` + `stages` 提示词流（辅助：`flow-kit workflow check\|new\|scope\|handoff`） | 日常交互式 L0–L3 开发；落 `workflow/{intents,specs,plans,incidents}/` 与 `.agents/confirmations.d/` | 与单仓自动状态机**二选一、禁混用** |
| **单仓自动状态机** | `flow-kit pipeline start \| step`（底层 `flow-kit run pipeline-run.mjs`） | 需停机点分流（工单 / 人件门 / `onFail` 重试）的单任务；落 `workflow/tasks/<task>/` | 与手动阶段流隔离 |
| **声明式多智能体 DAG** | `flow-kit workflow dag` / `compile` | 多节点 Fork/Join、隔离 Worktree 仲裁或跨宿主 IR 编译；落 `.agents/cache/dag-runs/` | 契约经 `agent-gateway` 校验 |
| **L2 混合运行时** | `flow-kit runtime run \| status \| list` | 引擎接管宏循环、代码符号索引、选测验证、Guard 配额与断点；落 `.agents/cache/runtime/` | 单步推理交宿主 CLI |

详参 `docs/dev/workflow-and-governance.md`。

## 核心不变量（常驻红线）

- **安装管线分层**：`buildPlan`（`src/install/plan.mjs`）按 `engine(10) → profile(20) → surface(21+) → profile.json(25) → host(30) → hooks(31) → mcp(32) → scaffold/git(40)` 入队，经两次语言覆盖与去重；`applyPlan` 统一 `writeAtomicSync` 落盘并用 `.agents/.kit/baseline/` + `git merge-file` 做三方合并。
- **清单回放单源**：安装命令新增「影响计划或渲染」的选项时，必须写进 `install-manifest.json` 并在 `src/commands/replay.mjs` 回放，否则 `diff` / `explain` / `doctor` / `remove-host` 会产生假漂移或把选项冲回默认值。
- **包内运行时收敛**：`isRuntimeEnginePath()`（`src/install/plan.mjs`）为唯一判定源；`.agents/scripts/**`、`.agents/hooks/**` 与 `.agents/tests/**` 不复制到目标项目，统一通过 `flow-kit run <script>` / `flow-kit hook <hook>` 调度。
- **退出码与 JSON 契约**：所有命令共享 `src/cli/exit.mjs`（0 成功、1 冲突/严格漂移、2 用法、3 target/manifest 缺失、4 未知宿主、5 IO、6 锁冲突）；`--json` 时 stdout 只输出单个 JSON 对象，进度走 stderr；禁止在命令内直接 `process.exit`。
- **宿主与模型单源**：宿主能力单一来源在 `src/hosts/registry.mjs`，禁止在 `plan.mjs` / `doctor.mjs` 按宿主名分支；模型注入（`src/models/resolve.mjs`）在 `readPlanEntry` 内、渲染与语言覆盖之后执行，`.agents/config/model-roles.local.json` 归用户所有、升级不覆盖。
- **门禁登记与预算**：新增硬门禁必须同步登记 `templates/engine/.agents/config/mechanism-registry.md` 与 `templates/engine/.agents/config/policy.json` 的 `mechanisms.required`，并严守 `templates/profiles/*/.agents/config/rule-budgets.txt` 字节/单行上限（先量预算再加行；本仓库根无 `.agents/`，`npm run policy:check` 在临时安装目录校验）。
- **L1 门禁语义契约**：L1 关单语义的「文档逐字锚 ↔ 机器判据 ↔ 负例测试」绑定单源在 `templates/engine/.agents/config/l1-gate-contracts.json`（解析器 `l1-gate-contracts.mjs`，kit CI 走 `npm run gate-contracts:check`，含反向覆盖硬拦与 `docs/workflow-contract-matrix.md` §3A 矩阵渲染零漂移，再生用 `--write-matrix`）；改门禁文本或判据须同笔更新契约表，禁止在消费方再抄条款字面量。
- **确认门意图保真**：`confirm-doc` 的 `delegated → approved`（含 `--reconfirm`）引文必须表达计划批准意图，拒绝拿普通任务请求充当计划批准（`BACKLOG #81`）；`commitmentFingerprint` 位于 `stage-gates.mjs`。
- **TUI 与测试隔离**：`src/tui/screen.mjs` 是唯一直接接触 stdin/stdout 的模块，交互原语须兼顾 `runPrompt` 与 `askLine` 降级路径；测试临时目录一律用 `tests/helpers/tmp.mjs` 的 `makeTmp()`。

## 按需参考文档索引

| 文档 | 覆盖内容 |
|---|---|
| `AGENTS.md` | 开发命令、硬性约定、测试与发版序列 |
| `docs/MODULE_MAP.md` | `src/` + `bin/` 模块依赖图（224 模块 / 零漂移）与 30 分钟上手路径 |
| `docs/dev/install-pipeline.md` | 安装管线细节、包内运行时、工件证据、技能分发、Workspace、宿主/模型/档位/泛化面 |
| `docs/dev/workflow-and-governance.md` | 工作流执行面收敛、治理与供应链命令、DAG 引擎（`src/workflow/`）、运行时防御（`src/governance/`） |
| `docs/dev/engine-templates.md` | 引擎模板治理面（行为评测、记忆生命周期、BM25、代码四门、pipeline-run、证明与交付健康链） |
| `docs/AI_NATIVE_ENGINE_HANDBOOK.md` | 引擎架构与机制说明书（§2.3/§3/§4/§7/§8） |
| `ROADMAP.md` & `BACKLOG.md` | Wave 1–10 路线图、缺口台账与行为评测定型记录 |
