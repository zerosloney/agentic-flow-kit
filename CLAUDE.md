# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目概览

`agentic-flow-kit` 是一个 Node.js ≥ 22、ESM、零运行时依赖的安装器 CLI。它把 AI-Native 工作流引擎（`.agents/`）、git 门禁、宿主适配层和 `wiki`/`workflow` 脚手架从零生成到任意项目，并按 15 个宿主（Trae、CodeBuddy、Codex、CodeArtsDoer、Claude Code、OpenCode、Qwen、PI、Cline、Command Code、Cursor、Qoder、ZCode、DSH（DeepSeek Harness）、Antigravity）各自的原生目录规范落盘（清单以 `src/hosts/registry.mjs` 为单源）。

- 包入口：`bin/flow-kit.mjs`；npm bin 名 `flow-kit`。
- 安装目标项目由 `--target` 指定，默认当前目录。
- 语言：`zh-CN`（默认）与 `en`；安装器输出用 `locales/<lang>/installer.json`，生成文件用 `locales/<lang>/overrides/`。
- 不引入运行时依赖；测试与打包只依赖 Node 内置模块和 npm 本身。

## 常用命令

测试、发版与「无 build / lint / 依赖安装步骤」的约定见 `AGENTS.md`「命令」「仓库约定」。

```bash
node bin/flow-kit.mjs --help
node bin/flow-kit.mjs install --agent claude --stack node --target <tmp>
node bin/flow-kit.mjs install --agent claude --stack node --guard-mcp --guard-role coder --guard-strict --target <tmp>
node bin/flow-kit.mjs add-host trae --target <tmp>
node bin/flow-kit.mjs add-skill ./my-skill --target <tmp>
node bin/flow-kit.mjs skills lint --target <tmp>
node bin/flow-kit.mjs upgrade --target <tmp>
node bin/flow-kit.mjs upgrade --target <tmp> --explain-policy --dry-run
node bin/flow-kit.mjs prune --target <tmp>
node bin/flow-kit.mjs explain .claude/agents/implementer.md --target <tmp>
node bin/flow-kit.mjs run --list
node bin/flow-kit.mjs run --root <tmp> check-scripts-syntax
node bin/flow-kit.mjs hook --list
node bin/flow-kit.mjs doctor --target <tmp>
node bin/flow-kit.mjs doctor --target <tmp> --matrix          # host × 保证矩阵（--json 可机读）
node bin/flow-kit.mjs sandbox enter --target <tmp> --dry-run sh  # 硬化容器会话入口
node bin/flow-kit.mjs evolve --target <tmp> --propose --json  # 周常离线演进报告/提案
node bin/flow-kit.mjs runtime run --goal "..." --executor claude --verification "npm test" --verify-plan .agents/config/verify-plan.json --guard-max-calls 40 --code-index auto --target <tmp>
node bin/flow-kit.mjs runtime list --stats --json --target <tmp>
node bin/flow-kit.mjs doctor --target <tmp> --attest --out proof.json
npm run doctor:self                       # 对当前仓库执行 doctor（需当前仓库已安装引擎）
```

辅助工具（一次性/只读，不参与安装流程）：

```bash
node tools/parity-report.mjs --project <project>
node tools/extract-from-project.mjs --project <project> [--dry-run]
node tools/make-en-host-overrides.mjs
node tools/make-en-host-overrides.mjs --check   # CI：英文覆盖缺失/过期/孤儿
node tools/lint-templates.mjs                   # CI：frontmatter / i18n / 运行态污染 / hosts×tiers×langs 渲染矩阵
node tools/module-map.mjs --check               # CI：docs/MODULE_MAP.md 与 import 依赖零漂移
node tools/module-map.mjs --write               # 改了 import 后重建模块地图托管块
node tools/new-host.mjs myhost [--hooks] [--permissions] [--mcp claude|opencode]
```

## 安装管线（核心）

命令分发在 `src/cli/main.mjs`。`install`、`add-host`、`upgrade` 最终都汇聚到 `src/commands/install.mjs` 的 `runInstall`：

1. `parseArgs`（`src/cli/args.mjs`）→ 读取 manifest、栈、语言、模型参数。
2. `buildPlan`（`src/install/plan.mjs`）生成计划条目。
3. `applyPlan`（`src/install/apply.mjs`）渲染文本、处理冲突、写盘并更新 manifest。
4. `writeManifest` 记录最终文件 sha256。

`buildPlan` 的顺序是理解安装结果的关键：

1. 静态层按优先级入队：engine 10、profile 20、surface 21+（按声明顺序）、host 30、scaffold/git 40；存在 surface 时追加 `profile.json`（25）；宿主层之后生成 Hook 合并条目（31）与 MCP 合并条目（32）。
2. 按 `targetRel` 应用语言覆盖（覆盖文件替换 `srcAbs`）→ 第一次去重。
3. 从覆盖后的 `.agents/skills/<name>/SKILL.md` 读取 frontmatter，动态生成宿主技能面。
4. 对生成项再应用一次语言覆盖 → 第二次去重（同一 `targetRel` 高优先级胜出）→ 类别过滤。

`applyPlan` 的写盘语义：

- 目标不存在 → 创建；目标哈希等于 manifest → 更新；被用户改过 → 三方合并或冲突跳过；非本工具安装 → 跳过；`--force` 覆盖。
- 落盘统一走 `writeAtomicSync`（同目录 `.tmp` 再 rename）；磁盘内容与待写文本相同时不重写（空跑 `upgrade` 不刷 mtime），stats 计数与日志口径不变。
- 文本直写文件的基线保存在 `.agents/.kit/baseline/<targetRel>`（默认 gitignore；`--no-baseline` 关闭，`--baseline` 重新开启）。升级时若用户改过且模板相对基线确有变化，以 baseline 为 base、磁盘为 ours、新模板为 theirs 调用 `git merge-file`：clean 自动写回并把基线更新为模板侧内容，conflict 写冲突标记、保留 manifest 旧哈希并计入 `conflict`。基线缺失时（旧装户 / fresh clone）先按 manifest 记录的模板侧哈希从目标仓 git 历史找回工具原文作 base（`recoverBaseline`）；找不到、二进制或 git 不可用时回退为哈希冲突跳过。合并块 / MCP / hooks 配置不存基线（自身已有合并语义）。
- `.gitattributes` / `.gitignore` 使用带标记的合并块，重复执行不重复追加。
- `manifest.schemaVersion` 记录 manifest 结构版本（当前 3）；`manifest.baseline` / `baselineVersion` 记录基线状态，基线内容不参与哈希（哈希口径见 `AGENTS.md`「硬性约定」）；`manifest.managedPermissions` 记录上次编译进各宿主配置的权限条目，`manifest.mergeOrigins` 记录合并型配置首次安装时是否已存在。`manifest.prevHooksPath` 记录安装前本地 `core.hooksPath`（`null` = 未设置；读到本工具的 `.githooks` 也按 `null` 记）：只在首次配置 git 时写入，升级 / 重装原样保留；完整 `uninstall` 且当前值仍是 `.githooks` 时据此还原，用户后来改过就不动，`remove-host` 不还原。
- `src/install/migrations.mjs` 在 `upgrade` 前按 `manifest.schemaVersion` 顺序加载 `migrations/<from>-<to>.mjs`，全部成功后才写 manifest，失败零写盘；`--dry-run` 只报告，`--json` 增加 `migration`。迁移只转换 manifest，不改目标文件；缺失 schemaVersion 视为 0，高于当前支持版本时拒绝升级。
- 派生工件（如 `workflow/INDEX.md`）生成后会重算哈希，并把被生成器改写的路径登记到 `manifest.derived`；`diff` 不对这些路径做静态模板比对。

`adopt` 用于接管已有安装（含缺失 manifest 的半安装树）：元数据优先取 `engine.json` 的 `options.{hosts,stack,language}` 与 `createdAt`，其次既有 manifest、宿主探测与参数；语言在候选集中按“与磁盘逐文件匹配数”择优。`src/commands/adopt.mjs` 复用 `buildState` 与 `readPlanEntry`，只把渲染结果完全一致的文件写入 manifest；合并块只比较托管块（块外用户内容不影响接管）；`workflow/INDEX.md` 按现状收录并登记 `derived`；`.agents/notes/engine-map.md` 等纯生成物与运行态文件不进 manifest。已改动 / 缺失 / 未识别文件分别报告且不覆盖，`--dry-run` 零写入；无可接管文件且无既有 manifest 时退出 1。

`diff` / `status` 复用 `buildPlan`、manifest 哈希与 `readInjectedModels`，只读输出 `unchanged` / `user-modified` / `kit-updated` / `orphan` / `missing`；不传 `--lang` 时跟随 manifest 语言。`prune` 复用同一套 orphan 分类：哈希与 manifest 一致才删，用户改过的保留并提示，`--force` 覆盖，删除后清理空目录；`prune --baseline` 额外清理 manifest 中已无对应文件的基线。`explain` 复用 `buildState` 与 `classifyEntry`，输出模板来源、语言覆盖、模型注入和哈希；语言覆盖会在 plan 条目上记录 `templateAbs` / `localeOverride`。

所有命令共享 `--json` 与退出码契约（`src/cli/exit.mjs`）：`--json` 时 stdout 只允许最终单对象，人类进度走 stderr；`--strict` 把冲突/漂移变成退出码 1。码值：0 成功、1 冲突或严格模式漂移、2 用法、3 target/manifest 缺失、4 未知宿主、5 IO、6 安装锁冲突（可重试）。新增错误类型时在 `exit.mjs` 登记 `err.code`，不要在命令里直接 `process.exit`。

`add-host` 只写 `category: 'host'`，并保留已安装的 stack / language；`upgrade` 按 manifest 记录的宿主和语言重放。`upgrade --explain-policy` 在应用前用 `src/install/policy-diff.mjs` 对比磁盘与本次渲染文本，只做策略面语义差分（gates / budgets / enums / roles / policy）；有变化才打印，`--json` 增加 `policyDiff`。

`install --auto-hosts` 通过 `src/hosts/detect.mjs` 只读探测宿主点目录与注册表声明的根级配置/记忆文件（如 `.mcp.json`、`opencode.json`、`QWEN.md`）；仅在未显式 `--agent` 时采用，探测为空报错。探测结果只进入 `--json` 的 `detectedHosts`，不写 manifest；TUI 用同一结果预选宿主。

`remove-host` / `uninstall` 同样以 manifest 哈希为安全闸：普通托管文件哈希一致才删，用户改过则跳过 / `--force` 覆盖。合并型配置（`merge-host` / `merge-mcp`）不能整文件删除：只有 `manifest.mergeOrigins[rel] === 'created'` 且哈希一致时才整体删除，否则只摘除托管 hook / 权限（按 `managedPermissions` 记录）/ MCP server，保留安装前已有的用户内容，文件变空才删。`remove-host` 只处理该宿主 `category: 'host'` 的文件和孤儿残留，根记忆文件（`rootMemory`，如 `CLAUDE.md`）视为用户文件、默认保留并停止托管；宿主集合变化后会用剩余宿主重渲染 engine.json / AGENTS.md / `.gitignore` 等宿主相关文件（仅当当前哈希仍等于 manifest）。`uninstall` 只移除带标记的合并块（保留块外用户内容，文件变空才删除），默认保留根记忆文件与用户改过的文件，全部清理完成才删除 manifest。完整卸载删除清单前先还原 `core.hooksPath`（见 `manifest.prevHooksPath`）。

## 包内运行时入口

`run` / `hook` 在通用 `parseArgs` 之前分派（`src/commands/runtime.mjs`），因为脚本参数可能自带 `--json` / `--root` 等旗标。入口从包内 `templates/engine/.agents/{scripts,hooks}` 解析目标，只消费 `--root` / `--lang` / `--list` 等入口选项，其余参数与 stdin 原样透传。目标根解析顺序：`--root` > `FLOW_KIT_PROJECT_ROOT` > 从 cwd 向上查找 `.agents` > cwd；子进程 cwd 固定为目标根，并注入 `FLOW_KIT_PROJECT_ROOT` / `FLOW_KIT_RUNTIME_ROOT` / `FLOW_KIT_RUNTIME_SCRIPTS` / `FLOW_KIT_RUNTIME_HOOKS`。

脚本的 `ROOT` 解析优先读取 `FLOW_KIT_PROJECT_ROOT`，回退到自身 `SCRIPT_DIR/../..`，因此既可由包内入口执行，也可直接执行安装副本。未知脚本 / hook 为 `UNKNOWN_SCRIPT` / `UNKNOWN_HOOK`（退出码 2），目标缺失为 `TARGET_MISSING`（3）。R5-1b 起安装面收缩：`.agents/scripts/**`、`.agents/hooks/**`（实现文件）与 `.agents/tests/**` 不再写入目标项目，项目内只保留 agent 声明面与配置；`isRuntimeEnginePath()`（`plan.mjs`）是唯一判定源，`migrations/1-2.mjs` 把旧 manifest 中的运行时条目摘除，并按旧哈希只清理未改动的磁盘副本。

`doctor` 的 `flow-kit cli` 检查用 `flowKitVersionDrift` 比对 PATH 上 `flow-kit` 与清单版本：standard/lean 给 advisory，enterprise 硬失败——钩子与 MCP 执行的是 PATH 上那个，而不是装出这棵树的版本。`cli-version` 同档位策略。

## 工件与证据

- `templates/scaffold/workflow/specs/_TEMPLATE/` 提供目录化 `spec.md` / `tasks.md` / `verify-report.md`；`templates/engine/.agents/scripts/check-spec-packages.mjs` 校验包内三件套、`## 验收标准`、任务勾选项、`## 结果` / `## 证据` 与 `结论: pass|fail|partial`。以 `_` 开头的目录跳过，脚本可独立运行（`--root` / `--json`，失败退出 1）。
- `agent-eval.mjs` 的 `recordEval` 在 JSONL 凭证外写版本化 `.agents/evals/eval-log.json`（`version: 1`、threshold、outcome），可用 `--no-eval-log` / `--eval-log` 控制；schema 为 `schemas/eval-log.schema.json`。既有 `results.jsonl` 行为不变。
- `sbom-license.mjs`（R3-8 供应链）从 `package-lock.json` 生成 SPDX 2.3 SBOM 到 `.agents/sbom/spdx.json`，并按 `.agents/config/license-policy.json`（schema `schemas/license-policy.schema.json`）的 allow/deny 闭集判定依赖许可证；`--check` 只读比对漂移，lockfile 缺失退出 2（fail-closed）。verify 安全段门 `sbom-license` 恒执法；判定纯函数（`judgeLicense` 等）可直接 import 测试。

## 技能包分发与准入

`src/skills/` + `src/commands/skills.mjs` 实现 `add-skill` / `remove-skill` / `skills lint`：

- 来源解析在 `src/skills/source.mjs`：local 直接复制；git 用 `git clone --depth 1 [--ref|#ref]`；npm 用 `npm install --no-save`。git/npm 必须显式 `--allow-network`，默认离线。
- lockfile 固定为 `.agents/skills.lock.json`（`src/skills/lock.mjs`，schema `schemas/skills-lock.schema.json`）：来源、版本、包校验和（排序后 `<rel>\0<sha256>\n` 再 sha256）与逐文件哈希。manifest 的 `skills` 段与 `manifest.files` 同步记录，供升级/移除与哈希闸使用。
- 准入规则在 `src/skills/lint.mjs`：frontmatter 必填、name 唯一且匹配目录、描述 ≤ 300 字符、可选 `triggers` 跨技能冲突、`evalTasks` 引用 `.agents/evals/tasks.tsv`、lockfile 漂移。`add-skill` 安装前复用同一套规则。
- 宿主技能面从磁盘 `.agents/skills/*/SKILL.md` 动态生成（`plan.mjs` 的外部技能补充）：add/remove 后用 `runInstall({categories:['host'], quiet:true})` 重放，不复制正文。
- `remove-skill` 只删 manifest 哈希一致的文件，用户改动需 `--force`；同时清理宿主指针目录与空目录。
- `agent-eval record --skill <name>` 写技能粒度凭证（eval-log schema 可选 `skill`），`agent-eval status` 聚合最新通过率。

全新安装可用性约定（R3-4 并入）：`templates/git/.gitleaks-baseline.json` 随安装落盘；`workflow-modules.txt` 空词表 = 不校验模块枚举（pipeline-run / kb-search）；wiki 计数忽略点文件（`.gitkeep`），模板 INDEX 与 `数据维护/README.md` 对齐；`check-secrets-lite` 扫「已跟踪 + 未跟踪未被忽略」；`pipeline-run` 的 `changedFiles` 剔除 manifest 记录且哈希未变的安装产物（首次工单不再误判越权）。

## 多仓 Workspace

`src/commands/workspace.mjs` 提供 `workspace init` / `workspace status`：清单固定为 `.flow-kit/workspace.json`（schema `schemas/workspace.schema.json`），只记录显式 `--repos` 列出的仓库，不做隐式发现。仓库必须在根目录内且含 `.git`；每仓独立安装，workspace 只读取各仓 `.agents/install-manifest.json` 的宿主 / 栈 / 语言 / 版本摘要。`init` 幂等并保留 `createdAt`；`status` 只读、路径消失标 `missingPath`。非法仓库 `BAD_REPO` → 退出码 2，缺清单 `NO_WORKSPACE` → 3；`--repos` 支持空格分隔（收集到下一个 `--flag`）与逗号分隔。`workspaceCommand` 由 `main.mjs` 在 `workspace` 子命令分派，不加载安装计划。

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
| `mcp <audit\|check-call\|stats\|guard>` | `src/commands/mcp.mjs`、`src/install/mcp-gateway.mjs`、`src/governance/guard-mcp.mjs` | MCP 网关的角色权限：审计调用、按角色判定单次调用、统计；`guard` 提供写 / 命令 / 提交带外中介 |
| `metrics <report\|export\|check>` | `src/commands/metrics.mjs`、`src/install/metrics.mjs` | AI-DORA 指标：报告 / OpenTelemetry 导出 / 阈值检查 |
| `arch <init\|check\|graph>` | `src/commands/arch.mjs`、`src/install/arch-guard.mjs` | 架构守卫：按预设初始化、检查边界违规、输出依赖图 |
| `sandbox <inspect\|init\|route\|exec>` | `src/commands/sandbox.mjs`、`src/install/sandbox.mjs` | 沙箱：检视引擎与策略现状、初始化策略、按指令高危等级路由、在沙箱内执行 |
| `gate [check\|badge\|init-ci]` | `src/commands/gate.mjs`、`src/ci/gate.mjs` | 门禁卡口：按变更集跑检查、生成徽章、生成 CI 工作流；`ci` 是同一处理器的别名（`flow-kit ci init` 等价 `gate init-ci`） |
| `hud` | `src/commands/hud.mjs`、`src/tui/hud.mjs` | 项目看板快照；`--watch` 实时刷新，`--json` 结构化输出 |
| `workflow <check\|build\|status\|board\|archive\|new\|step\|start\|abort\|watchdog\|scope\|test-impact\|handoff\|dag\|ticket\|heal\|worktree>` | `src/commands/workflow.mjs`、`src/workflow/*` | 工作流文档与 pipeline 状态机的一等入口；`pipeline` 是同一处理器的别名，`dag` / `ticket` / `heal` / `worktree` 子命令驱动多智能体执行层 |
| `govern [status\|posture\|report\|fix\|circuit\|taint\|sbom\|trust\|gateway]` | `src/commands/govern.mjs`、`src/governance/*` | 治理态势：11 探针聚合、成熟度定级、差距自愈、运行时熔断与污染台账、A-SBOM 与供应链信任库 |

## 工作流引擎（src/workflow/）

`flow-kit workflow` 与 `flow-kit pipeline` 由 `src/cli/main.mjs` 分派到同一个 `workflowCommand`（`src/commands/workflow.mjs`），两者子命令完全对称：文档面 `check` / `build` / `status` / `board` / `archive` / `new`，状态机面 `step` / `start` / `abort` / `watchdog`，护栏面 `scope` / `test-impact` / `handoff`；`dag` / `ticket` / `heal` / `worktree` 进一步驱动 `src/workflow/` 下的多智能体执行层。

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

## 宿主能力注册表

宿主能力的单一来源是 `src/hosts/registry.mjs`：字段语义、宿主目录约定与外部宿主接入以代码为准，叙述见 `docs/AI_NATIVE_ENGINE_HANDBOOK.md` §2.3 / §3 / §4 / §8.4。禁止在 `plan.mjs` / `doctor.mjs` 为某个宿主写硬编码分支；`templates/host-meta/` 不是 `templates/hosts/<host>` 的静态宿主文件，遍历时不要算进去。

安装面按模块单源：

- MCP：`src/install/mcp.mjs` 只补缺失同名 server、不覆盖用户内容；Qwen `settings.json` 与静态模板同路径，文件不存在时以静态模板打底。
- Hooks：`src/install/hooks.mjs` 生成 `merge-host` 条目（优先级 31），只替换托管条目、保留用户 hook；`doctor` 与安装共用 `readGatesSpecs`。
- 权限：`src/install/permissions.mjs` 按 `manifest.managedPermissions` 替换上次托管项、保留用户条目；不支持的 `tool` 类别编译结果带 `unsupported`。
- 开发容器：`src/install/devcontainer.mjs` 的生成器与运行时门 `check-devcontainer.mjs` 同表、必须同步；`tools/devcontainer-build.mjs` 静态层零 docker、构建层缺失 docker 时 fail-closed 退出 2。
- 技能分发：`skills.mode` 为 `native`（宿主目录指针壳）/ `shared`（读 `.agents/skills`）/ `index`（索引文件）。
- 模板维护门：`npm run lint:templates`（`tools/lint-templates.mjs`）；新增模板或宿主能力时先跑它，故意破坏模板必须能失败。

## 模型解析与注入

模型逻辑在 `src/models/`：

- `probe.mjs`：读取宿主配置、环境变量；只读 CLI 仅在显式允许时执行（1.5s 超时、失败静默）。
- `resolve.mjs`：合并 CLI / TUI / 本地配置 / 探测推荐 / `inherit`，输出每个宿主的 `{ code, judgment, review }`。
- `known.mjs`：只放已核实的推荐别名，不合成未知模型 ID。

优先级（高 → 低）：CLI `--model` > TUI > `.agents/config/model-roles.local.json` > 探测 + 推荐 > `inherit`。

关键约束：

- 模型注入发生在 `readPlanEntry` 内、渲染和语言覆盖之后，注入后的文本才进 manifest。
- 只有注册表声明了 `agents.modelField` 的宿主会写 `model` 字段；其余宿主只记录到本地配置。
- `.agents/config/model-roles.local.json` 是用户所有：不进 manifest、升级默认不覆盖；升级时如果该文件缺失，会从已安装子代理的 `model` 字段回收，避免静默回退为 `inherit`。
- `review` 与 `code` 相同时只告警（`REVIEW_SAME_AS_CODE`），不阻断安装；显式配置（CLI/TUI/本地）不会被静默改写。

## 模板与语言分层

- `templates/engine/`：通用 `.agents/` 引擎。栈无关但 ALM 专用的技能也留在这一层：`tfs-pr` 面向 Azure DevOps Server（自托管），任何技术栈都可能用到，不属于母项目残留。
- `templates/profiles/<stack>/`：dotnet / node / typescript / rust / go / java / python / cpp / empty 的栈配置与 `AGENTS.md`。栈专用技能也住这一层（如 dotnet 的 `csharp-quality-gates`）；`tools/lint-templates.mjs` 的技能存在性与 frontmatter 检查同时查 engine 与各 profile。
- `templates/surfaces/<surface>/`：组合式切面 `frontend` / `api` / `data`，按声明顺序以优先级 21+ 叠加在 stack（20）之上；同名路径后声明者覆盖。仅当存在 surface 时生成 `.agents/config/profile.json`；`src/install/profiles.mjs` 是闭集与解析的单一来源，`manifest.surfaces` 记录组合。
- `templates/scaffold/`：`wiki/`、`workflow/` 数据资产骨架。
- `templates/git/`：五钩子、`.gitattributes`、`.gitignore` 合并块。
- `templates/hosts/<host>/`：静态宿主适配文件（command / agent / hooks）。
- `templates/host-meta/`：动态技能指针/索引模板。
- `locales/<lang>/overrides/<targetRel>`：按目标路径镜像的覆盖，优先级高于模板；覆盖文件替换源文件（而不是合并）。
- Markdown 模板可用 `<!-- flow-kit:if pack=X -->` … `<!-- flow-kit:endif -->` 按 pack/tier 条件保留内容（标记行渲染后不出现）；`tools/lint-templates.mjs` 的 `closure` 面保证安装产物不悬空引用未安装目标、`directives` 面校验标记语法；JSON / 钩子等非 Markdown 模板不得使用标记。

安装器自身的提示文案在 `locales/<lang>/installer.json`，通过 `makeT(lang)` 读取；`zh-CN` 是回退语言。

## 安装档位、能力包与随包文档

`src/install/packs.mjs` 是档位别名、可选能力包与随包文档过滤的单一来源；`install` / `upgrade` 接受 `--tier lean|standard|enterprise`（支持别名 `solo -> lean`、`team -> standard`）、`--pack <list|all|none>` 与 `--hardened`；`add-host` 只追加宿主，拒绝这三类全局配置旗标并提示改用 `install` / `upgrade`。`--tier` 只区分工程治理与交付姿态，三档均安装同一套核心工作流文件（含 `.agents/skills/formal-verify/`；lean 档精简治理仪式内容），且三档默认均为 `packs: []`：

- 产物三层切分：包内参考手册（`PACKAGED_DOCS` / `PACKAGED_ONLY_RELS`）不再写入任何档位的目标项目，用户通过 `src/commands/docs.mjs`（`flow-kit docs [topic]`）按项目或 CLI 语言阅读。
- `lean`（别名 `solo`）：默认 `packs: []`，不生成 CI，仅保留本地引擎核心门禁。
- `standard`（默认，别名 `team`）：默认 `packs: []`，生成纯业务 CI（`verify --product`，仅跑业务构建/单测与代码门）；密钥扫描不默认阻断，只在安装摘要给 advisory（enterprise 才默认扫）；不含其余引擎策略、安全门与证据归档链。
- `enterprise` / `--hardened`：默认 `packs: []`（扩展能力包仍通过 `--pack` 按需开启），CI 跑全量引擎/安全门禁（`verify --full`、策略复评、`agent-eval --strict`、secrets/SBOM/devcontainer、记忆审计与统一证据/交付证明链），并按 registry `hardening.level` 分级加固——`managed`（claude）替换 `settings.hardened.json`（sandbox、MCP/权限 managed-only 键，权限数组由 `gates.json` 基线 + `hardened` 追加项编译覆盖，该文件**不**作为独立文件安装）；`permissions`（qwen / qoder / commandcode）编译 hardened 权限项；`hooks`（codebuddy / trae / zcode）只有命令门禁；`none`（opencode / pi / cline）无可配置面。`hardening.settings` 声明的文件作为宿主主配置替换源，不独立安装。
- `tier`、`packs` 与 `hardened` 写入 manifest 并经 `replay.mjs` 重放；`isHostTemplateIncluded` 由 `plan.mjs` 与 `doctor.mjs` 共用，避免宿主壳体检口径漂移。hardened 时额外写 `manifest.enterprise`（`posture`、每宿主级别、`gaps`、`proofChain`、`policyChecks`，默认档不写该字段）。`doctor` 显示档位、能力包、实际姿态、宿主矩阵与缺口（advisory），核对证明链（agent-eval / outcome-metrics / pipeline-state）与策略面（`.githooks` / CI / permissions），并继续报告 CI 缺失、宿主能力缺口（无 hooks / 无 modelField）、模型漂移和 manifest 漂移。

## AI-Native 治理面（引擎模板）

- 行为评测：`flow-kit run agent-eval`（实现随包）；敏感面在 `.agents/config/agent-eval.json`，凭证是 `.agents/evals/results.jsonl`（内容签名，不是提交号）。
- 确认门引文：`confirm-doc` 的 delegated 引文进入 approved（含 `--reconfirm`）必须表达对计划的批准（批准 / 同意 / 就按这份计划 / 开始 / approve / go ahead / ok 等）；计划生成前的工作请求会被拒绝（BACKLOG #81）。
- 多智能体接力（handoff）：信封验签 + 指令面检查（SECRET_LEAK 硬拒；SUSPICIOUS_DIRECTIVE 计 warnings，verify 文本输出与 hud 看板均可见并计入 warned 聚合）。
- 经验与记忆：`session-log.mjs`（运行态日志）、`memory-wiki.mjs`（生成 `wiki/_memory/`）、`memory-tier.mjs`（200 行 / 25KB 注入层）、`path-lease.mjs`（单写者租约）。
- 记忆生命周期：`memory-lifecycle.mjs` 确定性状态机（candidate / active / dormant / retired / superseded；记录 `.agents/memory/records.jsonl`，迁移审计 `.agents/memory/audit.jsonl`）：`decay` 只依赖 `now - max(lastHitAt, createdAt)`；`conflict` 按来源权威 rank → 时间 → id 裁决并保留双方来源；`promote` 只替换注入层 `memory:auto:begin/end` 托管块，写前用 `memory-tiers.json` 预算预检（超限不落状态）；`query` 统一检索记录 / claims / incidents / papercuts / 联邦仓库并写回 `.agents/cache/memory-hits.jsonl`；`report --check` 在预算溢出、托管块陈旧或未消解冲突时退出 1。口径 `.agents/config/memory-lifecycle.json`（schema `schemas/memory-lifecycle.schema.json`）；CI advisory。
- 检索与记忆度量：`kb-search.mjs` 默认 BM25 排序（CJK 二元组、零依赖），`--eval <file> --k N` 用同一批查询对比 legacy / BM25 hit@k，无可判查询输出 `insufficient-data`；注入块每条带 memory id，`confirm-doc --memory m-…` 把引用写入台账（校验记录存在），`outcome-metrics` 输出注入命中率与采纳率（缺源显式 insufficient）。
- 代码四门中的三个通用门：`check-architecture.mjs` 规则来自 `.agents/hooks/architecture-redlines.json`（`forbidden` / `noNavigationProperties` / `catchRequires`）；`check-delete-guard.mjs` 配置 `.agents/hooks/delete-guard.json`；`check-audit-fields.mjs` 配置 `.agents/hooks/audit-fields.json`。三份配置不随装分发，未配置 loud-skip，声明了的目标缺失仍 fail-closed。`code-notify-guard` 需经 `product-gates.json` 登记；`check-schema-residue.mjs` 连接串与豁免经参数 / 环境变量提供。
- 技术栈产品门是项目配置：`verify.mjs` 基础门表只含通用门，其余来自 `.agents/config/product-gates.json` 与 `product-gates.<名称>.json`（`when` 与 `commit-check.cjs` 同语义：路径存在 / 尾部 `*` / `pkg:<脚本路径>`；非法 exit 2；见 handbook §8.2）。dotnet profile 只带 `when` 守卫的中性默认值，后端测试、E2E、通知守卫由项目自行登记；`--mid` 仍给 `backend-test` 追加 `--unit-only`。
- 推送前测试同理：`commit-check.cjs` 的 `pushTests` 只在 `--range` 模式（`pre-push` 调用）执行，命令可用 `{old}` / `{new}`，`when` 声明脚本存在才启用，`whenEnv` 是环境开关；`pre-push` 自身不再写死任何技术栈的测试。
- 看板端口单源 `board-port.mjs`：基端口 8933，`FLOW_KIT_BOARD_SLOT` 按 `slot×10` 偏移（旧名 `SHIPYARD_SLOT` 兼容）；不再依赖包外的 `ports.mjs`。
- dotnet profile 的 `runtime-env.md`、`test-impact-map.json`、`lane-surfaces.txt`、`workflow-modules.txt` 是中性骨架：项目环境事实登记在 `.agents/notes/runtime-env.local.md`（本机私有），模块词表留空即不校验枚举。规则里引用 `backend/AGENTS.md`、`frontend/AGENTS.md` 这类项目文件一律写成「存在才读」——没有任何 profile 提供它们。
- 修复保护：`fix-task.mjs` 落 `.agents/cache/fix-task.json`，`pre-write-check.cjs` §2.5 在窗口内拦既有测试写入。
- 结果指标：`outcome-metrics.mjs`；闭环状态机静态检查：`check-pipeline-state.mjs` + `.agents/config/pipeline.json`。执行器 `pipeline-run.mjs` 支持 `inFlight` 落盘断点续跑（`next` / `resume`）、`--retry` verify 门重试预算、`--parallel` 并发门分支，并按 `stageArtifacts` 校验阶段产物；续跑时 `docsCommit` 以 HEAD 同主题提交判幂等。失败路由由 `pipeline.json` 的 `onFail`（`{to, retry}`）声明，run 文件记录 `retries` / `nextTarget`，`check-pipeline-state.mjs` 静态校验该表闭合。
- 流水线多角色与背书（`pipeline-run.mjs`，口径见 `.agents/commands/pipeline-run.md`）：工单按类型映射模型角色并裁剪上下文；代码 diff 独立复核——`review` 阶段另签复核工单、`code-review` 阶段校验，机器写入 `workflow/tasks/<task>/code-review.md` 的基准与范围，范围前移即重签；`verifyReviewEndorsement` 要求带上下文 id 的复核记录，L3 要两位不同会话、不同模型族，异构校验单源 `dispatch.json` 的 `reviewPolicy.enforceHeterogeneous`（出厂不强制）；队列熔断 `queuePolicy.enforceQueueBrake`（出厂不启用）；复盘处方沉淀到 `.agents/notes/prescriptions.json`；语义沙箱按 plan「改动方案」括号声明做符号级授权。背书凭证 `endorsement-protocol.mjs` 可由复核者经 `sign` 签署，读取端校验并绑定复核范围。
- 引擎侧评测与进化工具（随包分发，`flow-kit run <脚本>` 手动调用，不进任何门禁、不改流水线状态）：`agent-evaluator.mjs` 出评分卡与基准任务集，实测通过率可落进 `agent-eval.mjs` 凭证；`dynamic-test-impact.mjs` 解析 JS/TS、Python、Go 依赖图生成测试影响建议（advisory），触碰架构定义、全局策略、包清单或无法解析引用时建议回退全量；CI 与正式验证仍跑全量；`headless-driver.mjs` 是受控无头驱动与影子试跑（步数预算、总耗时 / 连续失败熔断、状态指纹空转拦截）；`skill-optimizer.mjs` 从处方与失败日志提炼补丁，在影子沙箱 A/B 对质，零回归且提升达标才应用；`timeline-trace.mjs` 按时序落 `.agents/traces/<run-id>.timeline.jsonl`，支持关键帧回溯与离线复盘包。处方单源 `.agents/notes/prescriptions.json`（读写单源 `self-healing-prescriptions.mjs`），各工具只读。
- 成本与延迟：`usage-log.mjs` 追加角色/模型调用凭据（`.agents/usage.jsonl`，gitignore）；`observability.mjs` 聚合 pipeline run 事件、verify 凭证、eval-log、usage 与复核产物，支持 `--format prom|otel` 与 `--baseline` 对比（handbook §7.7）；`metrics-core.mjs` 是聚合纯函数；口径 `.agents/config/observability.json`；缺 token/价格的调用记 `unpricedCalls`，不按 0 计费。
- 模型升级治理：`.agents/skills/model-upgrade/SKILL.md`；严格度分层：`.agents/config/steering.json` + `steering.mjs`。
- 策略即代码：`.agents/config/policy.json`（`schemas/policy.schema.json`）声明策略面路径、机制闭集、预算上限、枚举键与角色映射；`policy check|explain` 双向核对 `mechanisms.required` 与 `mechanism-registry.md`、校验台账行里反引号「脚本名.符号」引用的 kit 导出存在（issue #106）、复用 `rule-budget.mjs --all` 执法预算、校验 `workflow-enums.txt` / `pipeline.json` / `model-roles.json` / `pr-review.json` 引用；`gen-effective-policy` 生成 `workflow/effective-policy.md`；CI 跑 `npm run policy:check`（见 handbook §8.3）。
- 安装证明链：`src/install/attest.mjs` 生成 `flow-kit-attest/v1`（manifest/files/policy/evals/git 五段 sha256 链）；`doctor --attest [--out <file>]` 输出可归档证明，缺失/哈希不符时 `ok:false` 退出 1；证明不含时间戳/绝对路径/网络访问（schema `schemas/attestation.schema.json`；handbook §7.6）。安装证明只覆盖引擎安装面，排除 `workflow/`、`wiki/`、注入记忆、derived 工件与已接管 CI，避免正常交付运行后误报。
- 交付证明链：`src/install/delivery-attest.mjs` 生成 `flow-kit-delivery-attest/v1`，绑定 platform/ref/commit/runId/event、`flow-kit-evidence/v1` 证据包、可选制品摘要与可选安装证明；`flow-kit delivery attest|verify` 生成/校验，`sign delivery` / `verify-sig delivery` 可签名（schema `schemas/delivery-attestation.schema.json`）。enterprise 三平台 CI 模板在证据包后生成并校验交付证明。
- 部署记录链：`src/install/delivery-record.mjs` 生成 `flow-kit-delivery-record/v1`，追加到 `.agents/delivery/deployments.jsonl`；`flow-kit delivery record|promote|rollback` 绑定交付证明 root 与制品 sha256。promote 只允许 test→staging→production，Production 记录/晋升/回滚必须提供审批人，rollback 必须指向同证明、同制品的成功记录（schema `schemas/delivery-record.schema.json`）。enterprise CI 模板只记录 test 环境结果，不操作远端环境。
- 运行反馈闭环：`src/install/delivery-observe.mjs` 生成 `flow-kit-delivery-observation/v1`，追加到 `.agents/delivery/observations.jsonl`；`flow-kit delivery observe|status` 绑定部署记录与制品，`observe --input <metrics.json>` 按 `flow-kit-delivery-metrics-input/v1` 导入指标与观察元数据（CLI flags 字段级覆盖），`--incident` 必须命中 `workflow/incidents/` 真实文件，失败观察可用 `--create-incident <slug>` 生成 open incident 并在后续 healthy 观察中幂等回填恢复时间线，按 `.agents/config/delivery-health.json` 阈值聚合 `healthy` / `degraded` / `failed` / `insufficient-data`，失败时只输出同证明、同制品上一成功记录的 advisory 回滚建议（schema `schemas/delivery-observation.schema.json`）。AI-DORA 在存在生产部署台账时改用真实 CFR/MTTR/部署频次，无数据时保留既有代理口径且不把缺失当作 0。
- 运行健康门禁：`src/install/delivery-check.mjs` 生成 `flow-kit-delivery-check/v1`；`flow-kit delivery check` 只读消费指定记录的最新观察，`failed` 永远阻断，`degraded` 默认告警，`insufficient-data` 在 production 默认阻断、其他环境默认告警，可用 `--on-degraded` / `--on-insufficient-data` 显式覆盖；`--max-age-seconds` 启用后 stale 始终阻断。记录不存在/歧义退出 3，门禁失败退出 1，不写台账、不执行回滚（schema `schemas/delivery-check.schema.json`，契约见 `docs/delivery-check-spec.md`）。
- **新增硬门禁必须登记** `.agents/config/mechanism-registry.md`，并同步 `policy.json` 的 `mechanisms.required`（双向核对会拒绝漏登）；该文件受 `rule-budgets.txt` 字节/单行预算约束，新增行前先量预算。
- 未完成/已完成的缺口与验收口径见根目录 `BACKLOG.md`。

## TUI

`src/tui/` 是零依赖交互向导：

- `screen.mjs` 是 TUI 层中唯一接触 stdin/stdout 的模块，包含自研按键解码器；`flows.mjs` 组织安装/追加宿主/升级/体检流程。
- 交互终端下无参数运行进入菜单；无参数且非 TTY 时直接打印帮助。进入向导后若 raw mode 不可用，自动降级为编号问答。
- `wizard.mjs` 的 `buildInstallArgs` 负责把 TUI 选择转换成 CLI argv 形状。
- 新增交互原语时，同时考虑交互路径（`runPrompt` + widget）和降级路径（`askLine`）。

## 测试约定

- 测试要建临时目录时用 `tests/helpers/tmp.mjs` 的 `makeTmp(prefix)`，不要直接 `fs.mkdtempSync`：helper 登记本进程创建的目录并在进程退出时删掉，避免 `%TEMP%` 越攒越多。
- TUI 测试用 `PassThrough` / `EventEmitter` 模拟终端，并直接喂 CSI 转义序列验证按键解码。
- `node:test` / `node:assert/strict`、临时 git 仓库 + `FLOW_KIT_TEST=1`、新增测试文件归属见 `AGENTS.md`「测试约定」。

## 泛化面（2026-11 起）

- **栈注册单源**：`src/install/stack-registry.mjs`（菜单顺序 / 探测标记 / 默认端口描述 / 宿主权限命令 / devcontainer 映射）；`profiles.mjs`、`tokens.mjs`、`install.mjs`、`devcontainer.mjs` 全部由它派生。加栈 = 改注册表 + 加 `templates/profiles/<stack>/`；`tests/stack-registry.test.mjs` 守护注册表 ↔ STACKS ↔ schema 枚举一致（schema 枚举缺项会红）。
- **产品面单源**：`templates/engine/.agents/scripts/faces.mjs` 读 `.agents/config/project-faces.json`（ui / code / tests / data 前缀）。未配置 = 保守全触发；配置错误 = fail-closed。消费者：`.githooks/pre-commit`、`.githooks/commit-msg`、`hooks/pre-write-check.cjs`、`hooks/check-confirm-order.mjs`、`scripts/verify.mjs` 与 `confirm-doc.mjs` 脏路径、`verify-scope.mjs`、`check-regression-consistency.mjs`。dotnet 画像带默认面，其余画像留空。
- **门禁配置可见性**：`src/install/gate-summary.mjs` 在 install/upgrade 结束输出「门禁配置：未配置 N 项（=SKIP）」；doctor 有 `gate *` 与 `faces coverage` 检查；10 份项目级配置的字段与未配置语义见 `flow-kit docs configs`（源码 `templates/engine/.agents/notes/project-configs.md`）。
- **运行时双语**：`templates/engine/.agents/scripts/lang.mjs`（`runtimeLang` / `t()`，读 `engine.json` 的 `options.language`）；门禁脚本 SKIP/BLOCK 与 verify 内建门名已接入，zh 默认输出逐字节不变。
- **选测与证据机制**：`test-impact-map.json` 的 `runner`（kind/project/list/listNamePattern/filter）决定选测语义，generic 无 filter 模板回退全量；`regr-evidence-vocab.mjs` 与 `s23-convergence-audit.mjs` 的证据/命令白名单由 engine.json 栈 + product-gates + commit-check 命令生成。
- **升级路径**：升级/装户输出门禁配置报告；升级汇总单列「已安装后被修改、跳过」（不写冲突标记）。母仓升级预演与迁移清单在 `tmp/origin-migration/`（git 忽略，不入库）。
- **项目形态 / 端口 / 脚手架档位**：`--product web|api|library|cli|monorepo`（缺省自动探测，探测不出回退 web）经 `{{productNote}}` 渲染到根 AGENTS.md 与宿主 CLAUDE.md（非 web 形态替换「前端 dev 连 API」句，UI 实测阶段声明不适用）；`--api-port/--web-port` 写 manifest `ports` 与 engine.json `options.ports`（未显式指定不落字段，缺省继续跟随栈注册表）；`--scaffold full|minimal|none`（minimal 仅留 `wiki/INDEX.md`，none 不装脚手架）。三者均随 upgrade / add-host 重放。TUI 向导在「技术栈」之后依次问项目形态 / 端口 / 脚手架档位（`src/tui/flows.mjs` 的 `projectShapeFlow`）：端口只对 web、api 问，先选「栈默认」或「自定义」，留空沿用默认——选默认时端口不进 argv，manifest 不钉死；合法取值与端口规则同 CLI 共用（`install.mjs` 导出的 `PRODUCT_MODES` / `SCAFFOLD_MODES` / `parsePortNumber`）。
- **安装清单回放（单源）**：`src/commands/replay.mjs` 把安装清单变成 `buildPlan` / `buildVars` 的入参——diff / explain / doctor 漂移、remove-host、uninstall 重建「当初装出来的样子」都走它。安装命令新增「影响计划或渲染」的选项时：写进 manifest，并在这里回放。漏掉的后果有两种，都出过：非默认安装的假漂移（没装的文件被报「缺失」、渲染差异被报「模板更新」），以及 remove-host 收敛时把项目形态 / 端口改回默认值（`tests/diff.test.mjs` 有回归）。
- **wiki 名字随安装语言**：单源 `src/install/wiki-names.mjs`（`WIKI_NAMES`）与运行时副本 `templates/engine/.agents/scripts/wiki-names.mjs`（测试对拍，无键 = 中文缺省）。zh-CN 是模板物理路径；en 安装经 `localizePath` 翻译目标路径并在 `engine.json` 写 `options.wiki`。语言切换后旧命名文件成为孤儿（`prune` 只清未改动），用户内容不搬，doctor `wiki dir names` 提示手动迁移。
- **规则包（rules v1，实验性）**：`flow-kit rules validate|explain|check|init`；层序 legacy → stack.* → project → local，同 id 后者整条覆盖（`{id, enabled:false}` 禁用）。原语闭集、扫描面 / 门序 / 适配器口径 / 超时等参数参考见 `flow-kit docs configs`（源码 `templates/engine/.agents/notes/project-configs.md`「.agents/rules/ 与插件（rules v1）」）；装配单源 `src/rules/load.mjs`，CLI 与 doctor 共用。

