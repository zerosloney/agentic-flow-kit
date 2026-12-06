# tfs-cli 参考交付复演：证明链拆分与 CI 接管（2026-12-06）

## 1. 范围

- 被演练项目：`E:/Demo/cli-tools/tfs-cli`
- 演练副本：`E:/Demo/cli-tools/.flow-kit-rehearsal/tfs-cli-20261206-proof-ci`
- 引擎：当前 `agentic-flow-kit` 工作区代码（package version 2.15.1）
- 组合：Node.js 26 / Claude Code / GitHub Actions / standard
- 未执行：远端 Push、PR、合并、生产部署、真实 TFS 调用
- 原 `tfs-cli` 工作区保持干净

## 2. 已实现能力

### 2.1 安装证明与交付证明拆分

- `doctor --attest` 保留为安装证明入口，输出 `scope: installation`。
- 安装证明排除 `workflow/`、`wiki/`、注入记忆、derived 工件与已接管 CI，避免正常交付运行后误报。
- 新增 `flow-kit delivery attest|verify`，生成 `flow-kit-delivery-attest/v1`：
  - 绑定 platform / ref / commit / runId / event
  - 绑定 `flow-kit-evidence/v1` 证据包
  - 绑定可选制品摘要
  - 绑定可选安装证明
- 新增 `sign delivery` / `verify-sig delivery`，交付证明可签名验签。
- GitHub Actions、Azure Pipelines、GitLab CI 模板在证据包后生成并校验交付证明。

### 2.2 已有 CI 合并/接管

- 新增 `flow-kit adopt-ci`，支持 GitHub Actions、Azure Pipelines、GitLab CI。
- 以 `# >>> agentic-flow-kit CI` / `# <<< agentic-flow-kit CI` 托管块合并引擎门禁。
- 保留用户原有 job、step、stage 和配置。
- 支持 `--dry-run`、幂等重跑、冲突零写入。
- `upgrade` 只更新托管块；`diff` 按块比较；`uninstall` 只剥离托管块。

## 3. tfs-cli 复演结果

| 环节 | 结果 | 证据 |
|---|---|---|
| 原项目基线测试 | 143/143 通过 | 演练前 `npm test` |
| 引擎安装 | 210 创建 / 4 合并 / 1 跳过 | 安装输出；已有 CI 被安全跳过 |
| CI 接管 | `merged`，0 冲突 | `adopt-ci --json` |
| 用户 CI 保留 | 原 `ci` job 与 `npm test` 保留 | `.github/workflows/ci.yml` |
| 安装证明 | `ok: true`，43 项 doctor 0 失败 | `workflow/evidence/doctor-attest.json` |
| workflow 运行后安装证明 | root 保持不变，`ok: true` | `workflow/evidence/install-attestation.json` |
| 测试报告 | 143/143 通过 | `workflow/evidence/npm-test.txt` |
| 全量验证 | 17/17 通过 | `workflow/evidence/verify-full.txt` |
| SBOM / 许可证 | 通过 | `.agents/sbom/spdx.json` |
| 统一证据包 | 6 件证据校验通过 | `workflow/evidence/evidence-verify.json` |
| 交付证明 | `ok: true`，绑定 6 件证据与 npm 包制品 | `workflow/evidence/delivery-attestation.json` |
| 交付证明验签 | Ed25519 验签通过 | `workflow/evidence/delivery-sign-verify.json` |

安装证明 root：`f5663604bdf112f0f2736d9f23f0d92793e1f6b75e5372b6bf6fef17ce885624`

交付证明 root：`f79e6016378076368e169bcad99f6c207da5885112407845ced6c2dfddbe6b69`

## 4. 复演中处理的已知误报

`test/executor.test.js` 的测试密码样例被 secrets-lite 识别为疑似凭据。仅在隔离副本中添加了行内 `secrets-lite:allow`，原项目未修改。添加后 doctor 43 项全过。

## 5. 回归验证

- `npm test`：3083 通过、0 失败、9 跳过
- `npm run lint:templates`：通过
- `npm run check:i18n`：通过
- `git diff --check`：通过

## 6. 结论

两项能力已在 `tfs-cli` 隔离副本完成端到端复演：

1. 正常 workflow 运行不再破坏安装证明；交付证明独立绑定证据包与制品，并可签名验签。
2. 已有 CI 可安全接管，用户内容在升级和卸载过程中均被保留。

## 7. 制品晋升与部署记录复演（2026-12-06 续）

在新隔离副本 `E:/Demo/cli-tools/.flow-kit-rehearsal/tfs-cli-20261206-promotion` 中完成：

| 环节 | 结果 | 证据 |
|---|---|---|
| 原项目基线测试 | 143/143 通过 | `workflow/evidence/npm-test.txt` |
| 引擎安装与 CI 接管 | 安装成功；`adopt-ci` merged，0 冲突 | `.github/workflows/ci.yml` |
| 安装证明 | doctor 42 项 0 失败，root `cb8282f14a4968512f8bc215978ddff3230967cc9d9cf2fbcb0eac990ea3925d` | `workflow/evidence/doctor-attest.json` |
| 全量验证 | 17/17 通过 | `workflow/evidence/verify-full.txt` |
| 统一证据包 | 5/5 校验通过 | `workflow/evidence/evidence-verify.json` |
| 交付证明 | root `ca03153b922db89333468ef4904030c0589e3ce3ee6c008b6733d4e7e0ed6c27`，校验通过 | `workflow/evidence/delivery-verify.json` |
| Test 记录 | succeeded | `.agents/delivery/deployments.jsonl` |
| Staging 晋升 | succeeded，previous=test | `.agents/delivery/deployments.jsonl` |
| Production 无审批 | 拒绝：必须提供审批人 | `workflow/evidence/deployment-production-no-approval.json` |
| Production 晋升 1 | succeeded，approval=owner | `.agents/delivery/deployments.jsonl` |
| Production 晋升 2 | succeeded，approval=owner | `.agents/delivery/deployments.jsonl` |
| Production 回滚 | rolled-back，target=Production 晋升 1，approval=owner | `.agents/delivery/deployments.jsonl` |

部署台账共 5 条记录，全部绑定同一交付证明 root 与制品摘要 `dfa26d398aa0242cfec08640b6d0ed09d37c567f5cce9f79c1f58f47d1f505cd`。

本轮新增能力：

- `flow-kit delivery record|promote|rollback`
- `flow-kit-delivery-record/v1` schema
- `.agents/delivery/deployments.jsonl` 追加式台账
- Production 审批门禁
- 同一制品摘要晋升约束
- 回滚目标绑定与留痕
- 三平台 CI 模板生成 test 环境部署记录

全量回归：`npm test` 3092 通过、0 失败、9 跳过；`lint:templates`、`check:i18n`、`git diff --check` 均通过。原 `tfs-cli` 工作区保持干净。

## 8. 运行反馈闭环复演（2026-12-06 续）

在同一隔离副本 `E:/Demo/cli-tools/.flow-kit-rehearsal/tfs-cli-20261206-promotion` 中继续复演，未触碰原 `tfs-cli`：

| 环节 | 结果 | 证据 |
|---|---|---|
| 事故关联 | 新建 `INC-TFS-20261206`，状态 open | `workflow/incidents/2026-12-06-tfs-production-regression.md` |
| 失败观察 | errorRate 6.2%、availability 98.7%、P95 1800ms，健康状态 `failed` | `workflow/evidence/delivery-observe-failed.json` |
| 状态聚合 | 1 条观察，事故 ID 关联，健康状态 `failed` | `workflow/evidence/delivery-status-failed.json` |
| 回滚建议 | advisory，目标为同证明、同制品的 Production 晋升 1 | `workflow/evidence/delivery-status-failed.json` |
| 真实部署指标 | source=`deployment-ledger`，CFR 50%，MTTR 30s，部署频次 0.1/日 | `workflow/evidence/delivery-metrics.json` |
| 原项目状态 | `## master...origin/master`，无改动 | 复演后 `git status --short --branch` |

本轮新增能力：

- `flow-kit delivery observe|status`
- `flow-kit-delivery-observation/v1` schema 与 `.agents/delivery/observations.jsonl` 追加式台账
- `.agents/config/delivery-health.json` 健康阈值配置
- `healthy` / `degraded` / `failed` / `insufficient-data` 状态聚合
- 同证明、同制品上一成功记录的 advisory 回滚建议
- AI-DORA 在生产部署台账存在时改用真实 CFR/MTTR/部署频次，无数据时保留代理口径

最终回归：`npm test` 3108 通过、0 失败、9 跳过；`lint:templates`、`check:i18n`、`git diff --check` 均通过。

## 9. `delivery check` 健康门禁复演（2026-12-06 续）

在同一隔离副本中，对 Production 晋升 1 记录依次复演：

| 场景 | 观察/策略 | decision | exit | 证据 |
|---|---|---|---|---|
| 无观察 | production 默认 | fail | 1 | `workflow/evidence/delivery-check-insufficient.json` |
| healthy | errorRate 0.2%、availability 99.99%、P95 100ms | pass | 0 | `workflow/evidence/delivery-check-healthy.json` |
| degraded | errorRate 2%、availability 99.9%、P95 120ms | warn | 0 | `workflow/evidence/delivery-check-degraded.json` |
| failed | errorRate 6%、availability 98.7%、P95 1800ms | fail | 1 | `workflow/evidence/delivery-check-failed.json` |
| stale | healthy 观察 + `--max-age-seconds 60` | fail | 1 | `workflow/evidence/delivery-check-stale.json` |

`delivery check` 复演确认：

- production 无观察默认阻断；healthy 放行；degraded 默认告警；failed 永远阻断；stale 始终阻断。
- JSON 输出符合 `flow-kit-delivery-check/v1`，包含稳定 `decision`、`health`、`policy` 与 `reasons`。
- 命令只读，不写部署/观察台账，不执行回滚。
- 原 `tfs-cli` 工作区保持干净。

## 10. 指标输入、incident 闭环与 #36 回归（2026-12-06 续）

在同一隔离副本中继续复演：

| 环节 | 结果 | 证据 |
|---|---|---|
| 指标文件输入 | `observe --input` 导入 healthy 观察，门禁 pass/0 | `workflow/evidence/delivery-observe-input.json`、`delivery-check-after-input.json` |
| 非法 incident 引用 | `INC-DOES-NOT-EXIST` 被拒绝，退出 1，不写观察 | `workflow/evidence/delivery-observe-invalid-incident.json` |
| 自动生成 incident | 失败观察生成 `2026-12-06-input-regression.md`，门禁 fail/1 | `workflow/evidence/delivery-observe-create-incident.json`、`delivery-check-created-incident.json` |
| 恢复回填 | healthy 观察通过门禁，incident 时间线追加一次恢复记录 | `workflow/evidence/delivery-observe-recovery.json`、`delivery-check-recovered.json` |
| #36 真实安装回归 | 全新安装后修改 engine-map/effective-policy/INDEX/tmp 机器文件，首跑授权检查仍放行真实业务文件 | `tests/pipeline-executor.test.mjs` |

发布 runbook 已接入 Deploy 命令中英文说明，详见 `docs/delivery-release-runbook.md`；默认 CI 行为不变。

最终回归：`npm test` 3154 项，3145 通过、0 失败、9 跳过；`lint:templates`、`check:i18n`、`git diff --check` 均通过。原 `tfs-cli` 工作区保持干净。
