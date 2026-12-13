# CI 治理能力矩阵

`templates/git/` 下的三个 CI 模板（GitHub Actions、Azure Pipelines、GitLab CI/CD）必须按安装档位交付对齐的治理能力。本表是期望的唯一来源：`tests/ci-governance-matrix.test.mjs` 渲染 standard / enterprise 两套模板并逐格探测，任何漂移都会使测试失败。

## 档位策略

| 档位 | CI 阻断策略 |
| --- | --- |
| `lean` | 默认不生成 CI；显式 `--ci` 时按 standard 策略渲染 |
| `standard` | 纯业务 CI：`verify --product` 阻断业务构建/单测与代码门 + 依赖锁定/版本锁定/action SHA 固定/最小权限；密钥扫描不默认阻断（安装摘要与 doctor 给出 advisory），其余引擎策略、安全门（`sbom-license` / `devcontainer-decl`）与证据/交付链仅 `enterprise` 启用 |
| `enterprise` | 全量门禁：所有已配置且受支持的引擎/安全/产品门禁均阻断；行为评测使用 `--strict`；含统一证据包与交付证明链；未配置/不适用项仍跳过 |

`evidence-archive` 始终是 best-effort 归档，不属于质量门禁判定。`policy-review` 复用 `policy.json` 中的常驻资产数量上限、`rule-budgets.txt` 的字节预算与 `mechanism-registry.md` 的处置期限；退役候选仍由月度对账裁决，脚本只把已进入「待退役」或复评到期的机制变成强制待办。

## 状态口径

| 状态 | 含义 |
| --- | --- |
| 阻断 | 步骤存在，违规即流水线失败 |
| 告警 | 步骤存在，失败不阻断（GitHub `continue-on-error` / Azure `continueOnError` / GitLab `\|\| true`） |
| 漂移阻断 | 步骤存在且带 `--block-on-drift`：敏感面漂移判红；无基线、凭证过期、不达标仍只告警 |
| 具备 | 供应链控制已写入模板 |
| 缺失 | 应有而没有；一致性测试不允许出现 |
| 平台侧 | YAML 模板无法表达，须在平台配置，见文末清单 |
| 不适用 | 该平台没有对应物 |
| 未启用 | 该档位不启用此项（仅 `enterprise` 档包含） |

## 能力矩阵（standard）

| 能力 | 性质 | GitHub Actions | Azure Pipelines | GitLab CI/CD | 备注 |
| --- | --- | --- | --- | --- | --- |
| `static-gates` 静态门禁（`verify --product` 纯业务构建/单测与代码门） | 门禁 | 阻断 | 阻断 | 阻断 | — |
| `policy-review` 策略面与退役闭环（`policy check` + `policy review --check`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `local-gates-audit` 本地门禁接线审计（`check-local-gates`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `behavior-eval` 行为评测凭证检查（`agent-eval check`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `secrets-scan` 密钥扫描（`check-secrets.mjs`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用；standard 不阻断，安装摘要与 doctor 提示为 advisory |
| `sbom-license` SBOM 与许可证策略（`sbom-license.mjs --check`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `devcontainer-decl` 开发容器声明检查（`check-devcontainer.mjs`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `pipeline-state` 流水线状态闭合（`check-pipeline-state`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `memory-budget` 注入记忆预算审计（`memory-tier audit`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `memory-lifecycle` 记忆生命周期审计（`memory-lifecycle.mjs report --check`） | 门禁 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `locked-install` 锁定依赖安装（`npm ci` 失败即失败） | 供应链 | 具备 | 具备 | 具备 | 不得回退 `npm install`；显式 `exit`，不依赖 shell 默认 errexit |
| `kit-version-lock` kit 版本锁定（`agentic-flow-kit@{{kitVersion}}`） | 供应链 | 具备 | 具备 | 具备 | 不跑浮动 latest |
| `action-pin` 第三方 action 按完整 commit SHA 固定 | 供应链 | 具备 | 不适用 | 不适用 | Azure 用内置任务；GitLab 镜像由 `FLOW_KIT_IMAGE` 覆盖，摘要固定由项目侧决定 |
| `least-privilege` 最小令牌权限 | 供应链 | 具备 | 平台侧 | 平台侧 | GitHub 声明 `permissions: contents: read` |
| `evidence-archive` 统一证据包归档（评测 / SBOM / attestation；测试报告需 `--test-report` 额外传入） | 供应链 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `delivery-attestation` 交付证明（commit / runId / 证据包 / 制品摘要） | 供应链 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |
| `deployment-record` 部署记录（test 环境结果） | 供应链 | 未启用 | 未启用 | 未启用 | 仅 enterprise 启用 |

## 能力矩阵（enterprise）

| 能力 | 性质 | GitHub Actions | Azure Pipelines | GitLab CI/CD | 备注 |
| --- | --- | --- | --- | --- | --- |
| `static-gates` 静态门禁（`verify --full`） | 门禁 | 阻断 | 阻断 | 阻断 | — |
| `policy-review` 策略面与退役闭环（`policy check` + `policy review --check`） | 门禁 | 阻断 | 阻断 | 阻断 | 超预算、登记漂移、待退役或复评到期均阻断 |
| `local-gates-audit` 本地门禁接线审计（`check-local-gates`） | 门禁 | 阻断 | 阻断 | 阻断 | 已配置即强制 |
| `behavior-eval` 行为评测凭证检查（`agent-eval check`） | 门禁 | 阻断 | 阻断 | 阻断 | `--strict`：无凭证/过期/不达标/漂移均阻断 |
| `secrets-scan` 密钥扫描（`check-secrets.mjs`） | 门禁 | 阻断 | 阻断 | 阻断 | — |
| `sbom-license` SBOM 与许可证策略（`sbom-license.mjs --check`） | 门禁 | 阻断 | 阻断 | 阻断 | — |
| `devcontainer-decl` 开发容器声明检查（`check-devcontainer.mjs`） | 门禁 | 阻断 | 阻断 | 阻断 | 已配置即强制 |
| `pipeline-state` 流水线状态闭合（`check-pipeline-state`） | 门禁 | 阻断 | 阻断 | 阻断 | 已配置即强制 |
| `memory-budget` 注入记忆预算审计（`memory-tier audit`） | 门禁 | 阻断 | 阻断 | 阻断 | 已配置即强制 |
| `memory-lifecycle` 记忆生命周期审计（`memory-lifecycle.mjs report --check`） | 门禁 | 阻断 | 阻断 | 阻断 | 已配置即强制 |
| `locked-install` 锁定依赖安装（`npm ci` 失败即失败） | 供应链 | 具备 | 具备 | 具备 | 不得回退 `npm install`；显式 `exit`，不依赖 shell 默认 errexit |
| `kit-version-lock` kit 版本锁定（`agentic-flow-kit@{{kitVersion}}`） | 供应链 | 具备 | 具备 | 具备 | 不跑浮动 latest |
| `action-pin` 第三方 action 按完整 commit SHA 固定 | 供应链 | 具备 | 不适用 | 不适用 | Azure 用内置任务；GitLab 镜像由 `FLOW_KIT_IMAGE` 覆盖，摘要固定由项目侧决定 |
| `least-privilege` 最小令牌权限 | 供应链 | 具备 | 平台侧 | 平台侧 | GitHub 声明 `permissions: contents: read` |
| `evidence-archive` 统一证据包归档（评测 / SBOM / attestation；测试报告需 `--test-report` 额外传入） | 供应链 | 具备 | 具备 | 具备 | best-effort 归档；清单 `flow-kit-evidence/v1` 逐件带 sha256 |
| `delivery-attestation` 交付证明（commit / runId / 证据包 / 制品摘要） | 供应链 | 具备 | 具备 | 具备 | best-effort 生成并校验 `flow-kit-delivery-attest/v1`，与安装证明分离 |
| `deployment-record` 部署记录（test 环境结果） | 供应链 | 具备 | 具备 | 具备 | best-effort 生成 `flow-kit-delivery-record/v1`，不操作远端环境 |

## 平台侧清单

- Azure Pipelines：分支策略、合并队列、环境审批、服务连接权限在平台侧配置，YAML 模板无法表达；交付模板只保证流水线内门禁。
- GitLab CI/CD：保护分支、批准规则与合并检查（含流水线成功门）、环境与受保护 CI/CD 变量属于平台侧治理；交付模板只保证流水线内门禁。
- 可照着配置的政策模板与核对清单：`docs/release-platform-policy/azure-pipelines.md`、`docs/release-platform-policy/gitlab.md`。

## 平台侧本地核验

平台侧配置无法由仓库 YAML 完整表达，但可以先把只读 API 采集结果落成本地证据文件，再用统一脚本核验：

```bash
npm run check:platform-governance -- --file platform-governance.json --json
```

证据格式见 [platform-governance.schema.json](../schemas/platform-governance.schema.json)。Azure 核验保护分支、最少评审、构建验证、环境审批、服务连接、机密、流水线权限与证据保留；GitLab 核验保护分支、批准规则、流水线成功门、变量、环境、令牌、Runner 与证据保留。

脚本只读取本地 JSON，不连接远端、不修改平台配置；格式错误退出 2，控制项不满足退出 1，全部满足退出 0。

本清单只作只读说明，绝不修改远端的平台配置。
