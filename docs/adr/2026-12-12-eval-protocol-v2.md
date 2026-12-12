---
状态: accepted
日期: 2026-12-12
主题: eval-protocol-v2
---
# ADR — 行为评测协议 v2：holdout、多轮、成本与结果字段
<!-- 本仓自用 ADR；对应 BACKLOG 面「AI-Native 差距」第一批第 2 项，扩展既有 agent-eval 机制 -->

## 背景
现有 `agent-eval.mjs` 只回答「当前敏感面签名有没有一条新鲜、达标、可追溯的凭证」。它不回答三件事：
1. 凭证是否来自**未公开的任务**（当前 `tasks.tsv` 随安装树可见，容易针对题目优化）；
2. 一次全绿是否可复现（单轮结果，模型/宿主路由中途变化会被平均掉）；
3. 通过率之外，**代价**是多少（token/USD/时延未落账，无法比较「更好」与「更贵」）。

`agent-evaluator.mjs` 已有基准套件与 rubric，但一次运行只落一条凭证，且不记录 holdout、轮次、成本。CI 不能调用模型（零依赖、无凭据），所以评测自动化只能落在「本地/self-hosted 跑，CI 校验凭证」。

## 决策
**进，v2 为向后兼容的增量协议**：

| 字段 | 语义 | 门禁行为 |
|---|---|---|
| `runs` | 本轮真实重复次数（默认 1） | `minRuns`（模板默认 3）> 1 时，`runs < minRuns` 判红；旧凭证无字段按 1 计 |
| `variance` | 多轮通过率方差（可选） | 只展示，不单独判红 |
| `holdoutSignature` | 未公开任务集内容的 SHA-256（CRLF→LF 归一） | 配置 `holdout` 路径或 `requireHoldout: true` 时，缺失/不匹配判红 |
| `holdoutPassRate` | holdout 子集通过率 | 低于 `threshold` 判红；缺失判红 |
| `costUsd` | 本次评测总费用（可选） | 配置 `maxCostUsd` 时超限判红 |
| `latencyMs` | 本次评测墙钟（可选） | 配置 `maxLatencyMs` 时超限判红 |

配套：
- `record` 新增 `--runs` / `--holdout <path>` / `--holdout-pass-rate` / `--cost` / `--latency` / `--variance`；
- `agent-evaluator --runs N` 重复跑基准套件并聚合均值/方差，再落一条凭证；
- `agent-evaluator --runner "<cmd>"` 在每个 fixture 工作区执行外部命令（包装 claude / codex / gemini 或其他 agent CLI），退出码与输出作为 runResult；命令按引号感知切分，`shell:false`，出现分号、管道、重定向、反引号、美元符号等元字符直接拒绝；Windows `.cmd` / `.bat` shim 走校验后的 `cmd.exe /d /s /c`，仍不接受 shell 元字符。这是 headless 评测的适配口；
- holdout 任务包放在安装树之外（kit 侧 `tools/eval-holdout/`），通过 `--holdout` 传路径；装户自建 holdout 同理；
- `minRuns` / `holdout` / `requireHoldout` / `maxCostUsd` / `maxLatencyMs` 进 `.agents/config/agent-eval.json`；
- CI 只做 `check` 与签名漂移检测；真实评测在本地或 self-hosted runner 跑，缺执行器 loud-skip，不伪造凭证。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 只保留单轮签名凭证 | 零改动 | 无法证明可复现，也无法比较成本；题目可见导致过拟合 | 评测效度不够，AI-Native 的「证据」不成立 |
| 强制所有装户立即 `minRuns=3` | 一步到位 | 存量凭证全部失效，升级即红 | 破坏兼容；先用模板默认 + 旧字段按 1 计 |
| 在 CI 里直接调模型 | 全自动 | 零依赖与凭据边界被打破；模型/宿主不可控 | 与仓库约束冲突；用 self-hosted/本地跑、CI 验凭证 |
| 增量协议（选定） | 旧凭证可读，新装户默认更严 | 需要评测执行者按新字段落账 | 在效度与兼容之间取平衡 |

## 后果
- 新装户 `agent-eval.json` 默认 `minRuns: 3`；`record` 不传 `--runs` 会按 1 计并直接拒绝，不写入一条必红的凭证。存量装户配置未升级时 `minRuns` 缺省 1，行为不变。
- `holdout` 默认关闭（`null`），由项目显式启用；启用后 `check` 才要求 holdout 签名与通过率。
- `costUsd` / `latencyMs` 只记录，不改变默认门槛；需要预算约束的项目显式配 `maxCostUsd` / `maxLatencyMs`。
- 既有「多维效能评分」机制行扩口径（holdout/N-runs 拦截数），不新增机制行；预算只增少量字段。
- 后续若接 `flow-kit eval run`，本协议就是它的落账契约；执行器只负责产出字段，不改变门禁语义。
