# 安装管线、宿主与分发参考

本文件承接 `CLAUDE.md` 中安装器与分发面的详细设计，按需查阅。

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

## 宿主能力注册表

宿主能力的单一来源是 `src/hosts/registry.mjs`：字段语义、宿主目录约定与外部宿主接入以代码为准，叙述见 `docs/AI_NATIVE_ENGINE_HANDBOOK.md` §2.3 / §3 / §4 / §8.4。禁止在 `plan.mjs` / `doctor.mjs` 为某个宿主写硬编码分支；`templates/host-meta/` 不是 `templates/hosts/<host>` 的静态宿主文件，遍历时不要算进去。

安装面按模块单源：

- MCP：`src/install/mcp.mjs` 只补缺失同名 server、不覆盖用户内容；Qwen `settings.json` 与静态模板同路径，文件不存在时以静态模板打底。
- Hooks：`src/install/hooks.mjs` 生成 `merge-host` 条目（优先级 31），只替换托管条目、保留用户 hook；`doctor` 与安装共用 `readGatesSpecs`。
- 权限：`src/install/permissions.mjs` 按 `manifest.managedPermissions` 替换上次托管项、保留用户条目（支持 `buckets` 数组模型与 OpenCode `map` 键值模型及 `strictOnly` 按需严格门）；不支持的 `tool` 类别编译结果带 `unsupported`；`--guard-strict` 现覆盖 `claude` / `qwen` / `opencode`。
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
