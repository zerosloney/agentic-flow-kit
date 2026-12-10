# GitLab CI/CD 发布平台政策模板（只读）

> 本文件是只读政策模板，不参与安装渲染，也不会被 kit 写入项目。请复制后按项目实际替换占位符：`{{gitlabUrl}}`、`{{group}}`、`{{projectPath}}`、`{{projectId}}`、`{{groupId}}`、`{{pipeline}}`、`{{environment}}`、`{{mergeRole}}`、`{{minApprovals}}`、`{{deployRole}}`、`{{deployApproverGroup}}`、`{{runnerTag}}`、`{{artifactRetention}}`、`{{tokenExpiryDays}}`、`{{variable}}`、`{{runnerId}}`、`{{jobId}}` 等。
>
> agentic-flow-kit 只生成流水线 YAML（`templates/git/.gitlab-ci.yml`），绝不自动修改 GitLab 的保护分支、审批规则、环境与 CI/CD 变量等远端配置；以下条目须在平台侧人工落实并定期核对。
>
> 本模板与 `docs/CI_GOVERNANCE_MATRIX.md` 的「平台侧清单」逐项对应。只读核对结果可写入 `platform-governance.json`，再运行 `npm run check:platform-governance -- --file platform-governance.json --json` 做本地机器核验。
>
> 版本前提：多条审批规则、禁止作者自批、保护环境与部署审批属 GitLab Premium 及以上（以 GitLab 官方文档为准）。Free 版可用项目级「Approvals required」与受保护分支覆盖 G1、G2 的最低要求；覆盖不到的条目须在核对清单里注明落差。

## 与治理矩阵的对照

| 治理矩阵平台侧条目 | 本模板条目 |
| --- | --- |
| 保护分支 | G1 保护分支 |
| 批准规则与合并检查 | G2 合并请求审批规则；G3 流水线必须成功才能合并 |
| 环境与受保护 CI/CD 变量 | G4 CI/CD 变量；G5 保护环境与审批部署 |
| 平台侧清单之外的配套项 | G6 访问令牌范围；G7 Runner 标签与锁定；G8 证据保留 |

## 政策条目

| 条目 | 目的 | 建议值（含占位符） | 核对方式 |
| --- | --- | --- | --- |
| G1 保护分支（main 禁止直推、Maintainer 合并） | `main` 只能经受控合并进入，禁止直推与强推。 | `main` 与 `develop` 设为 Protected Branch；Allowed to push 设为 No one；Allowed to merge 为 `{{mergeRole}}`（建议 Maintainer）；关闭 force push；如使用 CODEOWNERS，开启 Code Owner Approval。 | 能力：Protected Branches。`GET /projects/{{projectId}}/protected_branches`；确认 `main` 的 `push_access_levels` 为 0、`merge_access_levels` 为 40（Maintainer）、`allow_force_push` 为 false。 |
| G2 合并请求审批规则 | 合并前获得规定数量的独立评审。 | 至少 `{{minApprovals}}` 名审批人（建议 2）；禁止作者自批；新推送后重置审批；关键路径使用 CODEOWNERS；规则覆盖 `main`。 | 能力：Merge request approval rules。`GET /projects/{{projectId}}/approval_rules`；确认审批人数与规则范围，并在项目审批设置中核对自批限制与重置策略。 |
| G3 流水线必须成功才能合并 | 交付模板生成的 `{{pipeline}}` 未通过时禁止合并。 | 开启 Merge checks 的 Pipelines must succeed，即 `only_allow_merge_if_pipeline_succeeds=true`；关闭 Skipped pipelines are considered successful，使 `[skip ci]` 不能绕过；仅允许合并到 `main` 的合并请求走该门禁。 | 能力：Merge checks（项目合并请求设置）。`GET /projects/{{projectId}}`；确认 `only_allow_merge_if_pipeline_succeeds` 为 true，并核对讨论解决与跳过 CI 的例外。 |
| G4 CI/CD 变量（protected + masked） | 机密只在受保护分支或保护标签可用，且不回显到日志。 | 机密变量 `{{variable}}` 设为 Protected 与 Masked；`FLOW_KIT_IMAGE` 等非机密配置变量设为 Protected；机密不写入 `.gitlab-ci.yml`；按环境使用 environment_scope。 | 能力：CI/CD variables。`GET /projects/{{projectId}}/variables`；逐项确认 `protected` 与 `masked` 标记、环境范围与变量类型。 |
| G5 保护环境与审批部署 | 生产部署需要受保护环境与人工审批。 | 环境 `{{environment}}` 设为 Protected Environment；允许部署的角色为 `{{deployRole}}`（建议 Maintainer）；部署审批人 `{{deployApproverGroup}}`；只有保护分支可部署；部署作业声明 `environment: {{environment}}`。 | 能力：Protected Environments 与 deployment approvals。`GET /projects/{{projectId}}/protected_environments`；确认环境与允许部署角色，并在部署记录中核对审批状态。 |
| G6 访问令牌范围 | CI 使用的令牌只具备完成任务所需的最小范围。 | 项目或组访问令牌仅授予 `read_repository`、`read_registry` 等必要 scope，确需写 API 时才给 `api`；有效期 `{{tokenExpiryDays}}`（建议不超过 90 天）；使用专用机器人账号并定期轮换；禁止把个人令牌放进 CI/CD 变量。 | 能力：Access tokens 与 Deploy tokens。`GET /projects/{{projectId}}/access_tokens`、`GET /groups/{{groupId}}/access_tokens` 与 `GET /projects/{{projectId}}/deploy_tokens`；核对 scope、到期时间与最近使用情况。 |
| G7 Runner 标签与锁定 | 任务只落在受控执行器上，避免共享 Runner 泄露凭据或污染构建。 | 使用专用 Runner 并打标签 `{{runnerTag}}`；锁定到项目或组（locked）；仅运行保护分支（protected）；限制 privileged 与 Docker socket；按镜像白名单覆盖 `FLOW_KIT_IMAGE`。 | 能力：Runners。`GET /projects/{{projectId}}/runners` 与 `GET /runners/{{runnerId}}`；确认 `locked`、`tag_list`、`access_level`（仅保护分支）与共享范围。 |
| G8 证据保留（artifacts 的 expire_in） | 保留可审计的流水线证据包，覆盖发布追溯窗口。 | enterprise 交付模板的 artifacts 使用 `expire_in: 30 days`（standard 档仅跑静态门禁、不生成证据包）；项目按合规要求将 `expire_in` 调整为 `{{artifactRetention}}`（不低于 30 天）；`flow-kit-evidence` 随作业归档，不得即时过期。 | 能力：CI/CD artifact retention。检查 enterprise 的 `.gitlab-ci.yml` 中 `artifacts.expire_in`；用 `GET /projects/{{projectId}}/jobs/{{jobId}}/artifacts` 确认证据包在保留期内可下载。 |

## 落地核对清单

- [ ] 已将 `{{gitlabUrl}}`、`{{group}}`、`{{projectPath}}`、`{{projectId}}` 等占位符替换为项目实际值。
- [ ] `main` 与 `develop` 已设为保护分支：禁止直推、关闭强推，合并角色为 `{{mergeRole}}`（Maintainer）。
- [ ] 合并请求审批规则要求至少 `{{minApprovals}}` 名审批人，禁止作者自批，并在新推送后重置审批。
- [ ] Merge checks 已要求流水线必须成功才能合并，且 `{{pipeline}}` 包含对应档位静态门禁（standard：`verify --product`；enterprise：`verify --full` + `agent-eval check --strict`）。
- [ ] 机密变量已设为 Protected 与 Masked，`FLOW_KIT_IMAGE` 等配置变量已设为 Protected。
- [ ] 环境 `{{environment}}` 已设为 Protected Environment，部署审批人与允许部署角色已核对。
- [ ] 访问令牌 scope 最小化，有效期不超过 `{{tokenExpiryDays}}`，并已登记轮换责任人。
- [ ] Runner 已打 `{{runnerTag}}` 标签、锁定到项目或组，并仅运行保护分支。
- [ ] enterprise 证据包 `flow-kit-evidence` 的 `expire_in` 不低于 `{{artifactRetention}}`，且到期前可下载（standard 档不生成证据包）。

> 变更须过评审：本模板及对应流水线模板的修改必须经 `{{deployApproverGroup}}` 评审；涉及门禁或证据保留规则的改动，须同步更新 `docs/CI_GOVERNANCE_MATRIX.md`。
