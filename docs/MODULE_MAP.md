# 模块地图与 30 分钟上手（R10-4）

本文件回答两件事：**代码在哪里**、**新会话最快怎么跑通一条闭环**。

模块地图由 `node tools/module-map.mjs --write` 生成，`--check` 做 import 依赖零漂移检查（CI 常驻）。
托管块外的内容手写；托管块内是代码扫描结果，任何 import 增删都必须重新生成，否则 CI 红。

## 30 分钟上手路径（安装 → new-task → 确认）

```bash
# 1) 安装引擎到临时项目（真实项目把 <tmp> 换掉）
node bin/flow-kit.mjs install --agent claude --stack node --target <tmp>

# 2) new-task：生成一份 L1 计划
cd <tmp>
flow-kit workflow new --topic demo-entropy --type plan

# 3) 确认：委托原话逐字入台账（approved）
flow-kit run confirm-doc.mjs -- workflow/plans/<date>-demo-entropy.md \
  --delegated "就按这份计划做 demo-entropy" --root .
```

- 想走到 `done`：按计划改代码、跑验证后再次 `confirm-doc`（approved → done），
  或用 `workflow-closeout` 技能一笔关单。
- 该路径只依赖 `flow-kit` 一条命令面；无需构建、无需安装依赖。
- **实测记录（2026-12-13，Windows 11 / Node v26.13.0，kit v2.17.6 + R10-4 工作区）**：上述 1→3
  脚本化路径完成耗时 **1549 ms**（安装约 1.4s，`workflow new` 与批准各 <0.1s），远低于 30 分钟预算。
  这是脚本化等价路径（`workflow new` 生成 plan 代替 agent 写 intent/spec），不含模型思考时间；
  人工走完含 intent/spec 的完整新任务，预算按 30 分钟设计。复现测试见
  `tests/quickstart-30m.test.mjs`。

## 分层速览

- `bin/`：CLI 入口（参数分派，业务实现在 `src/`）。
- `src/cli/`：命令注册与通用参数/退出码。
- `src/commands/`：命令处理器；`src/commands/workflow/` 是 `flow-kit workflow` 各子命令。
- `src/install/`：安装管线（plan / apply / manifest / baseline）、宿主安装面（hooks / MCP / 权限）、保证矩阵。
- `src/hosts/`：宿主能力注册表（唯一来源）。
- `src/workflow/`：工作流状态机、DAG、证据与编排；`dag/` 是执行层子模块。
- `src/governance/`：治理探针、态势、运行时防御、A-SBOM 与供应链。
- `src/rules/`、`src/skills/`、`src/models/`、`src/render/`、`src/runtime/`、`src/tui/`、`src/ci/`：规则包、技能分发、模型解析、模板渲染、混合运行时、终端向导、CI 卡口。

## 自动生成区

<!-- module-map:begin -->
- modules: 224 · internal edges: 804 · external bare: 0 · unresolved: 0 · outside: 0
- graph sha256: bfccba7d5aa4f9c9

| 层 | 模块数 |
|---|---|
| (src root) | 1 |
| bin | 1 |
| ci | 1 |
| cli | 4 |
| commands | 58 |
| git | 1 |
| governance | 22 |
| hosts | 3 |
| install | 48 |
| kernel | 6 |
| models | 3 |
| render | 1 |
| rules | 11 |
| runtime | 5 |
| skills | 5 |
| tui | 7 |
| workflow | 47 |

| 模块 | 层 | 内部依赖 |
|---|---|---|
| bin/flow-kit.mjs | bin | src/cli/exit.mjs<br>src/cli/main.mjs |
| src/ci/gate.mjs | ci | src/governance/probes.mjs<br>src/i18n.mjs<br>src/install/version.mjs<br>src/workflow/dag-ci-bridge.mjs |
| src/cli/args.mjs | cli | — |
| src/cli/exit.mjs | cli | — |
| src/cli/main.mjs | cli | src/cli/args.mjs<br>src/commands/add-host.mjs<br>src/commands/adopt-ci.mjs<br>src/commands/adopt.mjs<br>src/commands/arch.mjs<br>src/commands/bundle.mjs<br>src/commands/delivery.mjs<br>src/commands/devcontainer.mjs<br>src/commands/diff.mjs<br>src/commands/docs.mjs<br>src/commands/doctor.mjs<br>src/commands/evolution.mjs<br>src/commands/explain.mjs<br>src/commands/gate.mjs<br>src/commands/govern.mjs<br>src/commands/handoff.mjs<br>src/commands/hud.mjs<br>src/commands/hybrid-runtime.mjs<br>src/commands/install.mjs<br>src/commands/list-hosts.mjs<br>src/commands/mcp.mjs<br>src/commands/metrics.mjs<br>src/commands/new-host.mjs<br>src/commands/notary.mjs<br>src/commands/platform.mjs<br>src/commands/policy.mjs<br>src/commands/prune.mjs<br>src/commands/remove-host.mjs<br>src/commands/rules.mjs<br>src/commands/runtime.mjs<br>src/commands/sandbox.mjs<br>src/commands/sbom.mjs<br>src/commands/skills.mjs<br>src/commands/upgrade.mjs<br>src/commands/wiki.mjs<br>src/commands/workflow.mjs<br>src/commands/workspace.mjs<br>src/hosts/external.mjs<br>src/i18n.mjs<br>src/install/profiles.mjs<br>src/install/runtime-paths.mjs<br>src/tui/wizard.mjs |
| src/cli/tool-args.mjs | cli | — |
| src/commands/add-host.mjs | commands | src/cli/args.mjs<br>src/commands/install.mjs<br>src/i18n.mjs<br>src/install/manifest.mjs<br>src/install/target.mjs |
| src/commands/adopt-ci.mjs | commands | src/cli/args.mjs<br>src/commands/replay.mjs<br>src/install/atomic.mjs<br>src/install/ci-adopt.mjs<br>src/install/lock.mjs<br>src/install/manifest.mjs<br>src/install/plan.mjs<br>src/install/target.mjs<br>src/install/version.mjs<br>src/render/tokens.mjs |
| src/commands/adopt.mjs | commands | src/cli/args.mjs<br>src/commands/diff.mjs<br>src/commands/install.mjs<br>src/hosts/detect.mjs<br>src/hosts/registry.mjs<br>src/install/apply.mjs<br>src/install/derived.mjs<br>src/install/lock.mjs<br>src/install/manifest.mjs<br>src/install/packs.mjs<br>src/install/plan.mjs<br>src/install/target.mjs<br>src/install/version.mjs |
| src/commands/arch.mjs | commands | src/cli/args.mjs<br>src/install/arch-guard.mjs<br>src/install/target.mjs |
| src/commands/bundle.mjs | commands | src/install/notary.mjs<br>src/install/plan.mjs<br>src/install/version.mjs |
| src/commands/delivery.mjs | commands | src/cli/args.mjs<br>src/install/delivery-attest.mjs<br>src/install/delivery-check.mjs<br>src/install/delivery-observe.mjs<br>src/install/delivery-record.mjs<br>src/install/target.mjs |
| src/commands/devcontainer.mjs | commands | src/cli/args.mjs<br>src/install/devcontainer.mjs<br>src/install/manifest.mjs<br>src/install/target.mjs |
| src/commands/diff.mjs | commands | src/cli/args.mjs<br>src/commands/hud.mjs<br>src/commands/replay.mjs<br>src/i18n.mjs<br>src/install/apply.mjs<br>src/install/ci-adopt.mjs<br>src/install/derived.mjs<br>src/install/manifest.mjs<br>src/install/path-guard.mjs<br>src/install/plan.mjs<br>src/install/target.mjs<br>src/install/version.mjs<br>src/models/resolve.mjs<br>src/render/tokens.mjs |
| src/commands/docs.mjs | commands | src/cli/args.mjs<br>src/install/packs.mjs<br>src/install/runtime-paths.mjs<br>src/render/tokens.mjs |
| src/commands/doctor.mjs | commands | src/cli/args.mjs<br>src/commands/diff.mjs<br>src/commands/install.mjs<br>src/commands/sbom.mjs<br>src/git/config.mjs<br>src/governance/probes.mjs<br>src/hosts/registry.mjs<br>src/install/attest.mjs<br>src/install/baseline.mjs<br>src/install/devcontainer.mjs<br>src/install/faces.mjs<br>src/install/gate-summary.mjs<br>src/install/guarantees.mjs<br>src/install/hooks.mjs<br>src/install/manifest.mjs<br>src/install/mcp.mjs<br>src/install/notary.mjs<br>src/install/packs.mjs<br>src/install/permissions.mjs<br>src/install/plan.mjs<br>src/install/references.mjs<br>src/install/runtime-paths.mjs<br>src/install/target.mjs<br>src/install/tool-policy.mjs<br>src/install/user-hooks.mjs<br>src/install/version.mjs<br>src/install/wiki-names.mjs<br>src/models/resolve.mjs<br>src/rules/jsonc.mjs<br>src/rules/load.mjs<br>src/rules/model.mjs<br>src/rules/plugin-status.mjs |
| src/commands/evolution.mjs | commands | src/cli/args.mjs<br>src/commands/runtime-helpers.mjs<br>src/install/runtime-paths.mjs<br>src/workflow/prescription-flywheel.mjs |
| src/commands/explain.mjs | commands | src/cli/args.mjs<br>src/commands/diff.mjs<br>src/i18n.mjs<br>src/install/frontmatter.mjs<br>src/install/manifest.mjs<br>src/install/runtime-paths.mjs<br>src/install/target.mjs |
| src/commands/gate.mjs | commands | src/ci/gate.mjs<br>src/cli/args.mjs<br>src/governance/fixer.mjs |
| src/commands/govern.mjs | commands | src/cli/args.mjs<br>src/governance/agent-gateway.mjs<br>src/governance/fixer.mjs<br>src/governance/posture.mjs<br>src/governance/probes.mjs<br>src/governance/runtime-defense.mjs<br>src/governance/sbom.mjs<br>src/governance/supply-chain.mjs<br>src/tui/ansi.mjs |
| src/commands/handoff.mjs | commands | src/install/handoff.mjs<br>src/install/notary.mjs<br>src/install/target.mjs |
| src/commands/hook.mjs | commands | src/commands/runtime-helpers.mjs<br>src/git/config.mjs<br>src/hosts/registry.mjs<br>src/i18n.mjs<br>src/install/hooks.mjs<br>src/install/runtime-paths.mjs |
| src/commands/hud.mjs | commands | src/cli/args.mjs<br>src/tui/hud.mjs |
| src/commands/hybrid-runtime.mjs | commands | src/cli/args.mjs<br>src/governance/guard-mcp.mjs<br>src/install/target.mjs<br>src/runtime/hybrid-runtime.mjs<br>src/runtime/runtime-stats.mjs<br>src/runtime/verify-plan.mjs |
| src/commands/install.mjs | commands | src/cli/args.mjs<br>src/commands/bundle.mjs<br>src/commands/replay.mjs<br>src/git/config.mjs<br>src/hosts/detect.mjs<br>src/hosts/registry.mjs<br>src/i18n.mjs<br>src/install/apply.mjs<br>src/install/baseline.mjs<br>src/install/derived.mjs<br>src/install/forge.mjs<br>src/install/gate-summary.mjs<br>src/install/guarantees.mjs<br>src/install/lock.mjs<br>src/install/manifest.mjs<br>src/install/mcp.mjs<br>src/install/migrations.mjs<br>src/install/packs.mjs<br>src/install/plan.mjs<br>src/install/policy-diff.mjs<br>src/install/product-detect.mjs<br>src/install/profiles.mjs<br>src/install/runtime-paths.mjs<br>src/install/stack-registry.mjs<br>src/install/target.mjs<br>src/install/user-hooks.mjs<br>src/install/version.mjs<br>src/models/probe.mjs<br>src/models/resolve.mjs<br>src/render/tokens.mjs |
| src/commands/list-hosts.mjs | commands | src/cli/args.mjs<br>src/hosts/registry.mjs |
| src/commands/mcp.mjs | commands | src/cli/args.mjs<br>src/governance/guard-mcp.mjs<br>src/install/mcp-gateway.mjs<br>src/install/target.mjs<br>src/kernel/role-registry.cjs<br>src/workflow/mcp-server.mjs |
| src/commands/metrics.mjs | commands | src/cli/args.mjs<br>src/install/metrics.mjs<br>src/install/target.mjs<br>src/install/version.mjs |
| src/commands/new-host.mjs | commands | src/hosts/external.mjs<br>src/hosts/registry.mjs<br>src/install/runtime-paths.mjs |
| src/commands/notary.mjs | commands | src/install/attest.mjs<br>src/install/notary.mjs<br>src/install/target.mjs |
| src/commands/platform.mjs | commands | src/cli/args.mjs<br>src/install/target.mjs<br>src/workflow/control-plane-server.mjs<br>src/workflow/control-plane.mjs |
| src/commands/policy.mjs | commands | src/install/atomic.mjs<br>src/install/manifest.mjs<br>src/install/path-guard.mjs<br>src/install/policy-diff.mjs<br>src/install/target.mjs |
| src/commands/prune.mjs | commands | src/cli/args.mjs<br>src/commands/diff.mjs<br>src/i18n.mjs<br>src/install/baseline.mjs<br>src/install/lock.mjs<br>src/install/manifest.mjs<br>src/install/path-guard.mjs<br>src/install/references.mjs<br>src/install/target.mjs |
| src/commands/remove-host.mjs | commands | src/cli/args.mjs<br>src/cli/exit.mjs<br>src/commands/install.mjs<br>src/commands/prune.mjs<br>src/commands/replay.mjs<br>src/git/config.mjs<br>src/hosts/registry.mjs<br>src/i18n.mjs<br>src/install/apply.mjs<br>src/install/baseline.mjs<br>src/install/ci-adopt.mjs<br>src/install/hooks.mjs<br>src/install/lock.mjs<br>src/install/manifest.mjs<br>src/install/mcp.mjs<br>src/install/path-guard.mjs<br>src/install/permissions.mjs<br>src/install/plan.mjs<br>src/install/target.mjs<br>src/install/user-hooks.mjs<br>src/install/version.mjs<br>src/models/resolve.mjs<br>src/render/tokens.mjs |
| src/commands/replay.mjs | commands | src/install/packs.mjs |
| src/commands/rules.mjs | commands | src/cli/args.mjs<br>src/install/atomic.mjs<br>src/rules/evaluate.mjs<br>src/rules/load.mjs<br>src/rules/model.mjs<br>src/rules/plugin-status.mjs<br>src/rules/yaml.mjs |
| src/commands/runtime-helpers.mjs | commands | src/install/runtime-paths.mjs |
| src/commands/runtime.mjs | commands | src/commands/hook.mjs<br>src/commands/runtime-helpers.mjs<br>src/i18n.mjs<br>src/install/runtime-paths.mjs<br>src/install/version.mjs |
| src/commands/sandbox.mjs | commands | src/cli/args.mjs<br>src/install/devcontainer.mjs<br>src/install/manifest.mjs<br>src/install/sandbox.mjs<br>src/install/target.mjs |
| src/commands/sbom.mjs | commands | src/hosts/registry.mjs<br>src/install/attest.mjs<br>src/install/frontmatter.mjs<br>src/install/manifest.mjs<br>src/install/mcp.mjs<br>src/install/notary.mjs<br>src/install/path-guard.mjs<br>src/install/target.mjs<br>src/install/tool-policy.mjs<br>src/models/resolve.mjs |
| src/commands/skills.mjs | commands | src/cli/args.mjs<br>src/commands/install.mjs<br>src/hosts/registry.mjs<br>src/install/lock.mjs<br>src/install/manifest.mjs<br>src/install/target.mjs<br>src/skills/eval-harness.mjs<br>src/skills/lint.mjs<br>src/skills/lock.mjs<br>src/skills/source.mjs<br>src/skills/tiers.mjs |
| src/commands/upgrade.mjs | commands | src/cli/args.mjs<br>src/commands/install.mjs<br>src/i18n.mjs<br>src/install/manifest.mjs<br>src/install/migrations.mjs<br>src/install/target.mjs |
| src/commands/wiki.mjs | commands | src/cli/args.mjs<br>src/install/runtime-paths.mjs<br>src/install/target.mjs |
| src/commands/workflow.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/approvals.mjs<br>src/commands/workflow/bridge.mjs<br>src/commands/workflow/compile.mjs<br>src/commands/workflow/conformance.mjs<br>src/commands/workflow/dag.mjs<br>src/commands/workflow/docs.mjs<br>src/commands/workflow/handoff.mjs<br>src/commands/workflow/heal.mjs<br>src/commands/workflow/help.mjs<br>src/commands/workflow/import.mjs<br>src/commands/workflow/journal.mjs<br>src/commands/workflow/pipeline.mjs<br>src/commands/workflow/schedule.mjs<br>src/commands/workflow/scope.mjs<br>src/commands/workflow/shared.mjs<br>src/commands/workflow/subcommands.mjs<br>src/commands/workflow/ticket.mjs<br>src/commands/workflow/verify-plan.mjs<br>src/commands/workflow/worktree.mjs<br>src/install/target.mjs |
| src/commands/workflow/approvals.mjs | commands | src/cli/args.mjs<br>src/workflow/approval-workbench.mjs |
| src/commands/workflow/bridge.mjs | commands | src/workflow/native-bridge.mjs |
| src/commands/workflow/compile.mjs | commands | src/cli/args.mjs<br>src/hosts/registry.mjs<br>src/install/atomic.mjs<br>src/workflow/capability-matrix.mjs<br>src/workflow/compilers/index.mjs<br>src/workflow/ir.mjs |
| src/commands/workflow/conformance.mjs | commands | src/install/atomic.mjs<br>src/workflow/conformance.mjs |
| src/commands/workflow/dag.mjs | commands | src/cli/args.mjs<br>src/cli/exit.mjs<br>src/commands/workflow/help.mjs<br>src/governance/agent-gateway.mjs<br>src/workflow/agent-executor.mjs<br>src/workflow/dag-ci-bridge.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/dag-presets.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/commands/workflow/docs.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/shared.mjs<br>src/install/runtime-paths.mjs |
| src/commands/workflow/handoff.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/shared.mjs<br>src/install/handoff.mjs<br>src/install/runtime-paths.mjs |
| src/commands/workflow/heal.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/help.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/prescription-flywheel.mjs<br>src/workflow/self-healing.mjs |
| src/commands/workflow/help.mjs | commands | src/commands/workflow/subcommands.mjs |
| src/commands/workflow/import.mjs | commands | src/cli/args.mjs<br>src/workflow/requirement-importer.mjs |
| src/commands/workflow/journal.mjs | commands | src/cli/args.mjs<br>src/hosts/registry.mjs<br>src/workflow/host-run-adapter.mjs<br>src/workflow/run-journal.mjs |
| src/commands/workflow/pipeline.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/shared.mjs<br>src/install/runtime-paths.mjs |
| src/commands/workflow/schedule.mjs | commands | src/install/atomic.mjs<br>src/workflow/agent-executor.mjs<br>src/workflow/scheduling-policy.mjs |
| src/commands/workflow/scope.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/shared.mjs<br>src/install/runtime-paths.mjs |
| src/commands/workflow/shared.mjs | commands | src/install/runtime-paths.mjs<br>src/kernel/quote-command-arg.mjs |
| src/commands/workflow/subcommands.mjs | commands | — |
| src/commands/workflow/ticket.mjs | commands | src/commands/workflow/help.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/ticket-router.mjs |
| src/commands/workflow/verify-plan.mjs | commands | src/install/atomic.mjs<br>src/workflow/verification-planner.mjs |
| src/commands/workflow/worktree.mjs | commands | src/cli/args.mjs<br>src/commands/workflow/help.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/commands/workspace.mjs | commands | src/cli/args.mjs<br>src/cli/exit.mjs<br>src/install/manifest.mjs<br>src/install/version.mjs<br>src/workflow/control-plane.mjs<br>src/workflow/workspace-dag.mjs |
| src/git/config.mjs | git | — |
| src/governance/agent-gateway.mjs | governance | src/kernel/role-registry.cjs<br>src/rules/glob.mjs |
| src/governance/fixer.mjs | governance | src/governance/agent-gateway.mjs<br>src/governance/posture.mjs<br>src/governance/runtime-defense.mjs<br>src/governance/sbom.mjs<br>src/install/arch-guard.mjs<br>src/install/mcp-gateway.mjs<br>src/install/notary.mjs<br>src/install/sandbox.mjs<br>src/install/secrets-guard.mjs |
| src/governance/guard-mcp.mjs | governance | src/install/mcp-gateway.mjs<br>src/install/runtime-paths.mjs<br>src/install/version.mjs<br>src/workflow/agent-executor.mjs |
| src/governance/posture.mjs | governance | src/governance/agent-gateway.mjs<br>src/governance/probes.mjs<br>src/governance/runtime-defense.mjs<br>src/governance/sbom.mjs<br>src/governance/workflow-fact.mjs<br>src/install/manifest.mjs<br>src/install/notary.mjs<br>src/install/sandbox.mjs<br>src/install/version.mjs<br>src/skills/eval-harness.mjs |
| src/governance/probes.mjs | governance | src/governance/probes/arch.mjs<br>src/governance/probes/gateway.mjs<br>src/governance/probes/mcp.mjs<br>src/governance/probes/metrics.mjs<br>src/governance/probes/notary.mjs<br>src/governance/probes/policy.mjs<br>src/governance/probes/runtime.mjs<br>src/governance/probes/sandbox.mjs<br>src/governance/probes/sbom.mjs<br>src/governance/probes/secrets.mjs<br>src/governance/probes/skills.mjs<br>src/governance/probes/touches.mjs<br>src/install/arch-guard.mjs<br>src/install/mcp-gateway.mjs<br>src/install/sandbox.mjs |
| src/governance/probes/arch.mjs | governance | src/install/arch-guard.mjs |
| src/governance/probes/gateway.mjs | governance | src/governance/agent-gateway.mjs<br>src/governance/probes/touches.mjs |
| src/governance/probes/mcp.mjs | governance | src/install/mcp-gateway.mjs |
| src/governance/probes/metrics.mjs | governance | src/install/metrics.mjs |
| src/governance/probes/notary.mjs | governance | src/governance/probes/touches.mjs<br>src/install/attest.mjs<br>src/install/handoff.mjs<br>src/install/notary.mjs |
| src/governance/probes/policy.mjs | governance | src/install/policy-diff.mjs |
| src/governance/probes/runtime.mjs | governance | src/governance/runtime-defense.mjs |
| src/governance/probes/sandbox.mjs | governance | src/install/sandbox.mjs |
| src/governance/probes/sbom.mjs | governance | src/governance/probes/touches.mjs<br>src/governance/sbom.mjs<br>src/governance/supply-chain.mjs |
| src/governance/probes/secrets.mjs | governance | src/install/secrets-guard.mjs |
| src/governance/probes/skills.mjs | governance | src/skills/eval-harness.mjs |
| src/governance/probes/touches.mjs | governance | src/governance/sbom.mjs |
| src/governance/readonly-roles.cjs | governance | src/kernel/role-registry.cjs |
| src/governance/runtime-defense.mjs | governance | src/kernel/runtime-defense-core.cjs |
| src/governance/sbom.mjs | governance | src/hosts/registry.mjs<br>src/install/notary.mjs |
| src/governance/supply-chain.mjs | governance | src/governance/sbom.mjs<br>src/install/notary.mjs |
| src/governance/workflow-fact.mjs | governance | src/install/atomic.mjs |
| src/hosts/detect.mjs | hosts | src/hosts/registry.mjs |
| src/hosts/external.mjs | hosts | src/hosts/registry.mjs<br>src/kernel/is-object.mjs<br>src/kernel/workflow-features.mjs |
| src/hosts/registry.mjs | hosts | — |
| src/i18n.mjs | (src root) | — |
| src/install/apply.mjs | install | src/install/atomic.mjs<br>src/install/baseline.mjs<br>src/install/ci-adopt.mjs<br>src/install/derived.mjs<br>src/install/frontmatter.mjs<br>src/install/manifest.mjs<br>src/render/tokens.mjs |
| src/install/arch-guard.mjs | install | src/i18n.mjs<br>src/rules/glob.mjs |
| src/install/atomic.mjs | install | — |
| src/install/attest.mjs | install | src/install/manifest.mjs<br>src/install/notary.mjs |
| src/install/baseline.mjs | install | src/install/atomic.mjs<br>src/install/manifest.mjs<br>src/kernel/index.mjs |
| src/install/board-port.mjs | install | — |
| src/install/ci-adopt.mjs | install | src/install/manifest.mjs |
| src/install/delivery-attest.mjs | install | src/install/atomic.mjs<br>src/install/attest.mjs<br>src/install/evidence.mjs<br>src/install/notary.mjs |
| src/install/delivery-check.mjs | install | src/install/delivery-observe.mjs<br>src/install/delivery-record.mjs |
| src/install/delivery-observe.mjs | install | src/install/atomic.mjs<br>src/install/delivery-record.mjs<br>src/install/lock.mjs<br>src/install/notary.mjs |
| src/install/delivery-record.mjs | install | src/install/atomic.mjs<br>src/install/delivery-attest.mjs<br>src/install/lock.mjs<br>src/install/notary.mjs |
| src/install/derived.mjs | install | src/install/baseline.mjs<br>src/install/manifest.mjs<br>src/install/runtime-paths.mjs |
| src/install/devcontainer.mjs | install | src/install/stack-registry.mjs |
| src/install/evidence.mjs | install | src/install/notary.mjs |
| src/install/execution-guardrails.mjs | install | — |
| src/install/faces.mjs | install | src/rules/load.mjs<br>src/rules/model.mjs |
| src/install/forge.mjs | install | — |
| src/install/frontmatter.mjs | install | — |
| src/install/gate-summary.mjs | install | src/rules/jsonc.mjs<br>src/rules/load.mjs |
| src/install/guarantees.mjs | install | src/hosts/registry.mjs |
| src/install/handoff.mjs | install | src/install/notary.mjs |
| src/install/hooks.mjs | install | src/kernel/is-object.mjs |
| src/install/lock.mjs | install | — |
| src/install/manifest.mjs | install | src/install/atomic.mjs<br>src/kernel/index.mjs |
| src/install/mcp-gateway.mjs | install | src/install/execution-guardrails.mjs<br>src/kernel/role-registry.cjs |
| src/install/mcp.mjs | install | src/install/runtime-paths.mjs<br>src/kernel/is-object.mjs |
| src/install/metrics.mjs | install | src/install/delivery-observe.mjs<br>src/install/mcp-gateway.mjs<br>src/install/version.mjs |
| src/install/migrations.mjs | install | src/install/manifest.mjs |
| src/install/notary.mjs | install | — |
| src/install/packs.mjs | install | — |
| src/install/path-guard.mjs | install | — |
| src/install/permissions.mjs | install | src/install/hooks.mjs<br>src/kernel/is-object.mjs<br>src/render/tokens.mjs |
| src/install/plan.mjs | install | src/hosts/registry.mjs<br>src/i18n.mjs<br>src/install/apply.mjs<br>src/install/devcontainer.mjs<br>src/install/frontmatter.mjs<br>src/install/hooks.mjs<br>src/install/mcp.mjs<br>src/install/packs.mjs<br>src/install/permissions.mjs<br>src/install/runtime-paths.mjs<br>src/install/tool-policy.mjs<br>src/install/wiki-names.mjs<br>src/skills/lint.mjs<br>src/skills/tiers.mjs |
| src/install/policy-diff.mjs | install | src/install/apply.mjs<br>src/install/atomic.mjs<br>src/install/manifest.mjs<br>src/install/path-guard.mjs |
| src/install/product-detect.mjs | install | — |
| src/install/profiles.mjs | install | src/install/stack-registry.mjs |
| src/install/references.mjs | install | — |
| src/install/runtime-paths.mjs | install | — |
| src/install/sandbox.mjs | install | src/install/devcontainer.mjs<br>src/install/execution-guardrails.mjs<br>src/install/manifest.mjs |
| src/install/secrets-guard.mjs | install | src/install/secrets-scan-core.mjs<br>src/install/secrets-scan-pool.mjs |
| src/install/secrets-scan-core.mjs | install | — |
| src/install/secrets-scan-pool.mjs | install | src/install/secrets-scan-core.mjs |
| src/install/stack-registry.mjs | install | — |
| src/install/target.mjs | install | src/i18n.mjs |
| src/install/tool-policy.mjs | install | src/install/mcp.mjs |
| src/install/user-hooks.mjs | install | src/hosts/registry.mjs<br>src/install/atomic.mjs<br>src/install/lock.mjs<br>src/kernel/is-object.mjs |
| src/install/version.mjs | install | — |
| src/install/wiki-names.mjs | install | — |
| src/kernel/index.mjs | kernel | — |
| src/kernel/is-object.mjs | kernel | — |
| src/kernel/quote-command-arg.mjs | kernel | — |
| src/kernel/role-registry.cjs | kernel | — |
| src/kernel/runtime-defense-core.cjs | kernel | — |
| src/kernel/workflow-features.mjs | kernel | — |
| src/models/known.mjs | models | — |
| src/models/probe.mjs | models | src/hosts/registry.mjs |
| src/models/resolve.mjs | models | src/hosts/registry.mjs<br>src/install/frontmatter.mjs<br>src/install/runtime-paths.mjs<br>src/models/known.mjs<br>src/models/probe.mjs |
| src/render/tokens.mjs | render | src/hosts/registry.mjs<br>src/install/board-port.mjs<br>src/install/stack-registry.mjs<br>src/install/version.mjs<br>src/install/wiki-names.mjs |
| src/rules/adapters.mjs | rules | src/rules/errors.mjs<br>src/rules/jsonc.mjs<br>src/rules/model.mjs |
| src/rules/errors.mjs | rules | — |
| src/rules/evaluate.mjs | rules | src/rules/glob.mjs |
| src/rules/glob.mjs | rules | — |
| src/rules/jsonc.mjs | rules | — |
| src/rules/load.mjs | rules | src/install/runtime-paths.mjs<br>src/rules/adapters.mjs<br>src/rules/errors.mjs<br>src/rules/model.mjs |
| src/rules/model.mjs | rules | src/rules/errors.mjs<br>src/rules/jsonc.mjs<br>src/rules/yaml.mjs |
| src/rules/plugin-status.mjs | rules | — |
| src/rules/process-tree.mjs | rules | — |
| src/rules/run-tree.mjs | rules | src/rules/process-tree.mjs |
| src/rules/yaml.mjs | rules | src/rules/errors.mjs |
| src/runtime/code-index.mjs | runtime | — |
| src/runtime/hybrid-runtime.mjs | runtime | src/install/atomic.mjs<br>src/install/mcp-gateway.mjs<br>src/runtime/code-index.mjs<br>src/runtime/run-ledger.mjs<br>src/runtime/verify-plan.mjs<br>src/workflow/agent-executor.mjs |
| src/runtime/run-ledger.mjs | runtime | src/install/atomic.mjs |
| src/runtime/runtime-stats.mjs | runtime | — |
| src/runtime/verify-plan.mjs | runtime | — |
| src/skills/eval-harness.mjs | skills | src/install/execution-guardrails.mjs<br>src/install/sandbox.mjs<br>src/skills/lock.mjs |
| src/skills/lint.mjs | skills | src/install/frontmatter.mjs<br>src/install/manifest.mjs<br>src/skills/lock.mjs |
| src/skills/lock.mjs | skills | — |
| src/skills/source.mjs | skills | src/install/frontmatter.mjs<br>src/skills/lint.mjs |
| src/skills/tiers.mjs | skills | src/install/frontmatter.mjs<br>src/skills/lock.mjs |
| src/tui/ansi.mjs | tui | — |
| src/tui/flows.mjs | tui | src/commands/add-host.mjs<br>src/commands/doctor.mjs<br>src/commands/install.mjs<br>src/commands/remove-host.mjs<br>src/commands/upgrade.mjs<br>src/hosts/detect.mjs<br>src/hosts/registry.mjs<br>src/i18n.mjs<br>src/install/manifest.mjs<br>src/install/packs.mjs<br>src/install/profiles.mjs<br>src/install/stack-registry.mjs<br>src/models/probe.mjs<br>src/models/resolve.mjs<br>src/render/tokens.mjs<br>src/tui/ansi.mjs<br>src/tui/prompts.mjs |
| src/tui/hud.mjs | tui | src/governance/probes.mjs<br>src/install/manifest.mjs<br>src/install/mcp-gateway.mjs<br>src/install/metrics.mjs<br>src/install/version.mjs<br>src/runtime/hybrid-runtime.mjs<br>src/runtime/runtime-stats.mjs<br>src/skills/eval-harness.mjs<br>src/tui/ansi.mjs |
| src/tui/prompts.mjs | tui | src/tui/ansi.mjs<br>src/tui/screen.mjs<br>src/tui/widgets.mjs |
| src/tui/screen.mjs | tui | src/tui/ansi.mjs |
| src/tui/widgets.mjs | tui | src/tui/ansi.mjs |
| src/tui/wizard.mjs | tui | src/tui/flows.mjs<br>src/tui/prompts.mjs<br>src/tui/screen.mjs |
| src/workflow/agent-executor.mjs | workflow | src/governance/agent-gateway.mjs<br>src/kernel/role-registry.cjs<br>src/workflow/child-env.mjs<br>src/workflow/dag/exec.mjs<br>src/workflow/provider-usage.mjs<br>src/workflow/scheduling-policy.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/approval-workbench.mjs | workflow | src/workflow/agent-executor.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/run-store.mjs<br>src/workflow/run-journal.mjs |
| src/workflow/capability-matrix.mjs | workflow | src/hosts/registry.mjs<br>src/workflow/compilers/index.mjs<br>src/workflow/ir.mjs |
| src/workflow/child-env.mjs | workflow | src/install/execution-guardrails.mjs<br>src/install/mcp.mjs<br>src/install/sandbox.mjs |
| src/workflow/compilers/claude.mjs | workflow | src/workflow/compilers/common.mjs |
| src/workflow/compilers/common.mjs | workflow | src/hosts/registry.mjs<br>src/workflow/ir.mjs |
| src/workflow/compilers/dsh.mjs | workflow | src/workflow/compilers/common.mjs |
| src/workflow/compilers/index.mjs | workflow | src/workflow/compilers/claude.mjs<br>src/workflow/compilers/dsh.mjs<br>src/workflow/compilers/zcode.mjs |
| src/workflow/compilers/zcode.mjs | workflow | src/hosts/registry.mjs<br>src/workflow/compilers/common.mjs<br>src/workflow/ir.mjs |
| src/workflow/conformance.mjs | workflow | src/hosts/registry.mjs<br>src/kernel/index.mjs<br>src/workflow/compilers/common.mjs<br>src/workflow/compilers/index.mjs<br>src/workflow/ir.mjs |
| src/workflow/control-plane-server.mjs | workflow | src/workflow/approval-workbench.mjs<br>src/workflow/control-plane.mjs |
| src/workflow/control-plane.mjs | workflow | src/install/manifest.mjs<br>src/workflow/approval-workbench.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/run-store.mjs<br>src/workflow/run-journal.mjs<br>src/workflow/workspace-dag.mjs |
| src/workflow/dag-ci-bridge.mjs | workflow | src/governance/workflow-fact.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/self-healing.mjs<br>src/workflow/ticket-router.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/workflow/dag-engine.mjs | workflow | src/governance/agent-gateway.mjs<br>src/governance/workflow-fact.mjs<br>src/install/atomic.mjs<br>src/workflow/agent-executor.mjs<br>src/workflow/dag/approval.mjs<br>src/workflow/dag/budget.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/default-executor.mjs<br>src/workflow/dag/definition.mjs<br>src/workflow/dag/engine-load.mjs<br>src/workflow/dag/exec.mjs<br>src/workflow/dag/guards.mjs<br>src/workflow/dag/node-execution.mjs<br>src/workflow/dag/render.mjs<br>src/workflow/dag/run-store.mjs<br>src/workflow/dag/scheduler.mjs<br>src/workflow/dag/self-healing-step.mjs<br>src/workflow/dag/write-scope.mjs<br>src/workflow/self-healing.mjs<br>src/workflow/ticket-router.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/workflow/dag-presets.mjs | workflow | src/governance/agent-gateway.mjs<br>src/install/atomic.mjs<br>src/workflow/dag-engine.mjs |
| src/workflow/dag/approval.mjs | workflow | src/workflow/dag/constants.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/dag/budget.mjs | workflow | src/kernel/is-object.mjs |
| src/workflow/dag/conditions.mjs | workflow | src/governance/agent-gateway.mjs<br>src/kernel/is-object.mjs |
| src/workflow/dag/constants.mjs | workflow | src/governance/agent-gateway.mjs<br>src/governance/workflow-fact.mjs |
| src/workflow/dag/default-executor.mjs | workflow | src/governance/probes.mjs<br>src/workflow/child-env.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/exec.mjs<br>src/workflow/dag/test-impact.mjs |
| src/workflow/dag/definition.mjs | workflow | src/workflow/dag/budget.mjs<br>src/workflow/dag/conditions.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/fan-out.mjs |
| src/workflow/dag/engine-load.mjs | workflow | src/workflow/dag/budget.mjs<br>src/workflow/dag/definition.mjs<br>src/workflow/dag/run-store.mjs |
| src/workflow/dag/exec.mjs | workflow | — |
| src/workflow/dag/fan-out.mjs | workflow | src/kernel/is-object.mjs<br>src/workflow/dag/conditions.mjs |
| src/workflow/dag/guards.mjs | workflow | src/governance/agent-gateway.mjs<br>src/governance/runtime-defense.mjs<br>src/install/handoff.mjs<br>src/install/notary.mjs<br>src/workflow/dag/constants.mjs |
| src/workflow/dag/node-execution.mjs | workflow | src/governance/runtime-defense.mjs<br>src/workflow/dag/budget.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/ticket-router.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/workflow/dag/render.mjs | workflow | src/workflow/dag/constants.mjs |
| src/workflow/dag/run-lock.mjs | workflow | — |
| src/workflow/dag/run-store.mjs | workflow | src/install/atomic.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/definition.mjs<br>src/workflow/dag/run-lock.mjs |
| src/workflow/dag/scheduler.mjs | workflow | src/workflow/dag/budget.mjs<br>src/workflow/dag/conditions.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/exec.mjs<br>src/workflow/dag/fan-out.mjs<br>src/workflow/dag/run-store.mjs<br>src/workflow/dag/write-scope.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/workflow/dag/self-healing-step.mjs | workflow | src/governance/runtime-defense.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/prescription-flywheel.mjs<br>src/workflow/self-healing.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/dag/test-impact.mjs | workflow | src/install/runtime-paths.mjs<br>src/kernel/quote-command-arg.mjs |
| src/workflow/dag/write-scope.mjs | workflow | src/governance/agent-gateway.mjs |
| src/workflow/host-run-adapter.mjs | workflow | src/workflow/run-journal.mjs |
| src/workflow/ir.mjs | workflow | src/kernel/is-object.mjs<br>src/kernel/workflow-features.mjs<br>src/workflow/dag/definition.mjs |
| src/workflow/mcp-server.mjs | workflow | src/governance/probes.mjs<br>src/install/handoff.mjs<br>src/install/mcp-gateway.mjs<br>src/install/notary.mjs<br>src/install/version.mjs<br>src/kernel/role-registry.cjs<br>src/workflow/dag-ci-bridge.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/dag/definition.mjs<br>src/workflow/dag/run-store.mjs<br>src/workflow/prescription-flywheel.mjs<br>src/workflow/self-healing.mjs<br>src/workflow/ticket-router.mjs<br>src/workflow/worktree-arbiter.mjs |
| src/workflow/native-bridge.mjs | workflow | src/hosts/registry.mjs<br>src/kernel/index.mjs<br>src/workflow/run-journal.mjs |
| src/workflow/prescription-flywheel.mjs | workflow | src/governance/runtime-defense.mjs<br>src/install/atomic.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/self-healing.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/provider-usage.mjs | workflow | — |
| src/workflow/requirement-importer.mjs | workflow | src/kernel/is-object.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/run-journal.mjs | workflow | src/install/atomic.mjs<br>src/kernel/index.mjs<br>src/workflow/dag/constants.mjs<br>src/workflow/dag/run-lock.mjs<br>src/workflow/dag/run-store.mjs |
| src/workflow/scheduling-policy.mjs | workflow | src/workflow/dag/budget.mjs<br>src/workflow/dag/definition.mjs |
| src/workflow/self-healing.mjs | workflow | src/install/atomic.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/ticket-router.mjs | workflow | src/kernel/role-registry.cjs |
| src/workflow/verification-planner.mjs | workflow | src/workflow/dag/test-impact.mjs |
| src/workflow/workspace-dag.mjs | workflow | src/install/atomic.mjs<br>src/kernel/is-object.mjs<br>src/workflow/child-env.mjs<br>src/workflow/dag-engine.mjs<br>src/workflow/dag/budget.mjs<br>src/workflow/dag/definition.mjs<br>src/workflow/dag/exec.mjs<br>src/workflow/ticket-router.mjs |
| src/workflow/worktree-arbiter.mjs | workflow | — |
<!-- module-map:end -->

## 维护约定

- 改了任何 `import` / `export ... from`：跑 `node tools/module-map.mjs --write` 并提交本文件。
- CI 跑 `npm run module-map:check`；文档与代码不一致即失败。
- 新增顶层目录时，先更新上面的「分层速览」再生成。
