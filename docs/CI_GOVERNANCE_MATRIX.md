# CI 治理能力矩阵

`templates/git/` 下的三个 CI 模板（GitHub Actions、Azure Pipelines、GitLab CI/CD）必须交付对齐的治理能力。本表是期望的唯一来源：`tests/ci-governance-matrix.test.mjs` 逐格探测每个模板的真实内容，任何漂移都会使测试失败。

## 状态口径

| 状态 | 含义 |
| --- | --- |
| 阻断 | 步骤存在，违规即流水线失败 |
| 告警 | 步骤存在，失败不阻断（GitHub `continue-on-error` / Azure `continueOnError` / GitLab `\|\| true`） |
| 漂移阻断 | 步骤存在且带 --block-on-drift：敏感面漂移判红；无基线、凭证过期、不达标仍只告警 |
| 具备 | 供应链控制已写入模板 |
| 缺失 | 应有而没有；一致性测试不允许出现 |
| 平台侧 | YAML 模板无法表达，须在平台配置，见文末清单 |
| 不适用 | 该平台没有对应物 |

## 能力矩阵

| 能力 | 性质 | GitHub Actions | Azure Pipelines | GitLab CI/CD | 备注 |
| --- | --- | --- | --- | --- | --- |
| `static-gates` 静态门禁（`verify --full`） | 门禁 | 阻断 | 阻断 | 阻断 | — |
| `local-gates-audit` 本地门禁接线审计（`check-local-gates`） | 门禁 | 告警 | 告警 | 告警 | — |
| `behavior-eval` 行为评测凭证检查（`agent-eval check`） | 门禁 | 漂移阻断 | 漂移阻断 | 漂移阻断 | 试点期 advisory + --block-on-drift：漂移判红 |
| `secrets-scan` 密钥扫描（`check-secrets.mjs`） | 门禁 | 告警 | 告警 | 告警 | — |
| `sbom-license` SBOM 与许可证策略（`sbom-license.mjs --check`） | 门禁 | 告警 | 告警 | 告警 | — |
| `devcontainer-decl` 开发容器声明检查（`check-devcontainer.mjs`） | 门禁 | 告警 | 告警 | 告警 | — |
| `pipeline-state` 流水线状态闭合（`check-pipeline-state`） | 门禁 | 告警 | 告警 | 告警 | — |
| `memory-budget` 注入记忆预算审计（`memory-tier audit`） | 门禁 | 告警 | 告警 | 告警 | — |
| `memory-lifecycle` 记忆生命周期审计（`memory-lifecycle.mjs report --check`） | 门禁 | 告警 | 告警 | 告警 | — |
| `locked-install` 锁定依赖安装（`npm ci` 失败即失败） | 供应链 | 具备 | 具备 | 具备 | 不得回退 `npm install`；显式 `exit`，不依赖 shell 默认 errexit |
| `kit-version-lock` kit 版本锁定（`agentic-flow-kit@{{kitVersion}}`） | 供应链 | 具备 | 具备 | 具备 | 不跑浮动 latest |
| `action-pin` 第三方 action 按完整 commit SHA 固定 | 供应链 | 具备 | 不适用 | 不适用 | Azure 用内置任务；GitLab 镜像由 `FLOW_KIT_IMAGE` 覆盖，摘要固定由项目侧决定 |
| `least-privilege` 最小令牌权限 | 供应链 | 具备 | 平台侧 | 平台侧 | GitHub 声明 `permissions: contents: read` |
| `evidence-archive` 统一证据包归档（测试报告 / 评测 / SBOM / attestation） | 供应链 | 具备 | 具备 | 具备 | best-effort 归档；清单 `flow-kit-evidence/v1` 逐件带 sha256 |

## 平台侧清单

- Azure Pipelines：分支策略、合并队列、环境审批、服务连接权限在平台侧配置，YAML 模板无法表达；交付模板只保证流水线内门禁。
- GitLab CI/CD：保护分支、批准规则、环境与受保护 CI/CD 变量属于平台侧治理；交付模板只保证流水线内门禁。
- 可照着配置的政策模板与核对清单：`docs/release-platform-policy/azure-pipelines.md`、`docs/release-platform-policy/gitlab.md`。

本清单只作只读说明，绝不修改远端的平台配置。
