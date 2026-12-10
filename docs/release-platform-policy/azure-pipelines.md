# Azure Pipelines 发布平台政策模板（只读）

> 本文件是只读政策模板，不参与安装渲染，也不会被 kit 写入项目。请复制后按项目实际替换占位符：`{{org}}`、`{{project}}`、`{{repo}}`、`{{pipeline}}`、`{{environment}}`、`{{serviceConnection}}`、`{{variableGroup}}`、`{{agentPool}}`、`{{approverGroup}}`、`{{bypassGroup}}`、`{{minReviewers}}`、`{{retentionDays}}`、`{{validityHours}}`、`{{serviceConnectionOwner}}`、`{{pipelineMaintainerGroup}}` 等。
>
> agentic-flow-kit 只生成流水线 YAML（`templates/git/azure-pipelines.yml`），绝不自动修改 Azure DevOps 的分支策略、审批、服务连接等远端配置；以下条目须在平台侧人工落实并定期核对。
>
> 本模板与 `docs/CI_GOVERNANCE_MATRIX.md` 的「平台侧清单」逐项对应。只读核对结果可写入 `platform-governance.json`，再运行 `npm run check:platform-governance -- --file platform-governance.json --json` 做本地机器核验。

## 与治理矩阵的对照

| 治理矩阵平台侧条目 | 本模板条目 |
| --- | --- |
| 分支策略 | A1 主分支保护；A2 合并策略与 squash 规则；A3 构建验证 |
| 合并队列 | A2 合并策略与 squash 规则（启用合并队列时同步核对） |
| 环境审批 | A4 环境保护与审批（部署阶段） |
| 服务连接权限 | A5 服务连接权限 |
| 平台侧清单之外的配套项 | A6 变量组与机密；A7 流水线权限与代理池；A8 证据保留 |

## 政策条目

| 条目 | 目的 | 建议值（含占位符） | 核对方式 |
| --- | --- | --- | --- |
| A1 主分支保护（禁止直推、必须走 PR、最少评审人、关联工作项） | 阻止绕过评审直达 `main`，保证每次变更可追溯。 | `main` 与 `develop` 设为受保护分支：禁止直接推送；必须走 PR；最少评审人 `{{minReviewers}}`（建议 2）；禁止请求者批准自己的变更；必须关联工作项；Bypass 仅限 `{{bypassGroup}}`（无紧急通道则不设）。 | 能力：Branch policies。执行 `az repos policy list --org https://dev.azure.com/{{org}} --project {{project}} --repository-id {{repo}}`，确认目标分支上存在最少评审人、工作项关联等策略，并核对 Bypass 列表。 |
| A2 合并策略与 squash 规则 | 统一合并历史，减少无意义的合并提交。 | 仅允许 Squash merge；关闭 Merge commit 与 Rebase；PR 完成后删除源分支；提交消息保留 PR 编号；启用合并队列时，队列规则与 `{{pipeline}}` 的验证结果一致。 | 能力：Merge strategy policy 与 repository merge options。用 `az repos policy list` 确认合并策略存在；核对仓库选项仅保留 Squash，并确认合并队列设置。 |
| A3 构建验证（必须通过交付模板生成的流水线） | 进入主分支的变更必须先通过交付模板生成的流水线。 | 在 `main`、`develop` 上配置 Build validation，引用流水线 `{{pipeline}}`（由 `templates/git/azure-pipelines.yml` 生成）；触发方式 Automatic；策略要求 Required；有效期 `{{validityHours}}`（建议 12 小时）；流水线必须包含对应档位的静态门禁：standard 为 `verify --product`（纯业务构建/单测与代码门），enterprise 为 `verify --full` 并含行为评测阻断门 `agent-eval check --strict`（不得设 `continueOnError`）。 | 能力：Build validation policy。执行 `az repos policy build list --org https://dev.azure.com/{{org}} --project {{project}} --repository-id {{repo}}`，确认 `{{pipeline}}` 已挂到目标分支；核对流水线 YAML 中对应档位的门禁步骤存在。 |
| A4 环境保护与审批（部署阶段） | 部署阶段引入人工审批与门禁，避免未审变更进入目标环境。 | 部署作业显式引用 `environment: {{environment}}`；审批人 `{{approverGroup}}`（建议至少 2 人）；启用分支控制，仅允许 `main` 部署；按需启用独占锁与工作时间窗；不允许跳过审批。 | 能力：Environment approvals and checks。逐个核对 `{{environment}}` 的审批人与检查项，并确认部署作业引用了该环境、分支控制覆盖 `main`。 |
| A5 服务连接权限（最小权限、所有者与授权检查） | 限制部署凭据的影响面，防止流水线越权访问订阅或集群。 | 服务连接 `{{serviceConnection}}` 按环境拆分；只授予所需资源范围的最小角色；所有者 `{{serviceConnectionOwner}}`；禁止授予所有流水线访问权限；定期核对授权用户与凭据有效期。 | 能力：Service connections security。执行 `az devops service-endpoint list --org https://dev.azure.com/{{org}} --project {{project}}` 列出连接；逐项核对所有者、授权流水线与角色范围。 |
| A6 变量组与机密 | 机密不进入 YAML 与日志，变量按流水线最小授权。 | 变量组 `{{variableGroup}}` 保存跨流水线配置；机密使用 secret 变量或链接 Azure Key Vault；变量组仅授权给 `{{pipeline}}`；禁止在 YAML 中硬编码令牌。 | 能力：Variable groups 与 secret variables。执行 `az pipelines variable-group list --org https://dev.azure.com/{{org}} --project {{project}}`；确认机密以 secret 或 Key Vault 引用保存，且流水线权限最小。 |
| A7 流水线权限与代理池 | 限制谁能修改、运行流水线，并隔离构建代理。 | 仅 `{{pipelineMaintainerGroup}}` 可编辑 `{{pipeline}}`；运行与排队权限按组授予；代理池 `{{agentPool}}` 只授权给本项目；自托管代理使用专用身份，不存放长期凭据。 | 能力：Pipeline security 与 Agent pools。执行 `az pipelines pool list --org https://dev.azure.com/{{org}} --project {{project}}`；核对代理池可见范围与流水线权限，确认没有默认的“所有流水线”授权。 |
| A8 证据保留（PublishPipelineArtifact 的保留期） | 保留可审计的证据包，满足发布追溯与合规窗口。 | enterprise 交付模板以 `PublishPipelineArtifact@1` 上传 `flow-kit-evidence`（standard 档仅跑静态门禁、不生成证据包）；构建与工件保留期 `{{retentionDays}}`（建议不少于 30 天，并按合规要求上调）；保留期不得短于发布追溯窗口。 | 能力：Retention policy（构建与工件）。读取 `_apis/build/retention` 的保留设置，确认保留天数不少于 `{{retentionDays}}`；在 enterprise 流水线运行记录中确认 `flow-kit-evidence` 工件可下载。 |

## 落地核对清单

- [ ] 已将 `{{org}}`、`{{project}}`、`{{repo}}`、`{{pipeline}}` 等占位符替换为项目实际值。
- [ ] `main` 与 `develop` 禁止直接推送、必须走 PR，最少评审人 `{{minReviewers}}`，且必须关联工作项。
- [ ] 合并策略仅保留 Squash，合并队列与 `{{pipeline}}` 的验证结果一致。
- [ ] 构建验证引用 `{{pipeline}}`，且流水线包含对应档位的静态门禁（standard：`verify --product`；enterprise：`verify --full` + `agent-eval check --strict`）。
- [ ] 部署环境 `{{environment}}` 已配置审批、分支控制与部署作业引用。
- [ ] 服务连接 `{{serviceConnection}}` 已按最小权限授权，并核对所有者与授权流水线。
- [ ] 变量组 `{{variableGroup}}` 的机密已加密或 Key Vault 化，且仅授权给 `{{pipeline}}`。
- [ ] 流水线编辑、运行权限与代理池 `{{agentPool}}` 的授权范围已收紧。
- [ ] enterprise 证据包 `flow-kit-evidence` 的保留期满足 `{{retentionDays}}`，且在运行记录中可下载（standard 档不生成证据包）。

> 变更须过评审：本模板及对应流水线模板的修改必须经 `{{approverGroup}}` 评审；涉及门禁或证据保留规则的改动，须同步更新 `docs/CI_GOVERNANCE_MATRIX.md`。
