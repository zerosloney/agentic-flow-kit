---
状态: accepted
日期: 2026-12-12
主题: hybrid-runtime
---
# ADR — L2 混合运行时：引擎拥有宏循环，宿主 CLI 拥有模型微循环
<!-- 本仓自用 ADR；对应「AI-Native 差距」执行面 -->

## 背景
当前引擎是控制面：`pipeline-run` 发 `PIPELINE-STOP work-order`，等外部 Agent 执行；`agent-executor` 能驱动外部 CLI，但只做单节点调用。引擎不拥有任务循环、上下文装配、验证回流、预算与断点，导致：

- 任务能否跑完取决于宿主是否“记得继续”；
- 上下文由各宿主自行拼，引擎看不到；
- 验证失败后是否修复、修复几轮，没有统一裁决；
- token / 成本 / 步数没有跨步骤账本；
- 中断后无法只凭机器状态续跑。

同时，直接做 L3（引擎自己调模型 API）会引入模型 SDK、凭据管理、流式协议与多模型适配，超出零依赖安装器的边界。

## 决策
**进，落 L2 混合运行时**：

| 层 | 归谁 | 内容 |
|---|---|---|
| 宏循环 | 引擎 | `src/runtime/hybrid-runtime.mjs`：任务状态、上下文装配、步骤派发、验证、失败回流、预算、断点、报告。 |
| 模型微循环 | 宿主 CLI | `agent-executor` 的 `claude` / `codex` / `gemini` / `cmd:` / `stdio:`：单步内的推理与工具调用。 |
| 状态 | 引擎 | `.agents/cache/runtime/<runId>.json`（运行态、gitignore）：steps、usage、lastVerification、status、stopReason。 |
| 验证 | 引擎 | `--verification <cmd>`，每步成功后执行；命令按引号切分、`shell:false`、拒绝元字符；失败输出回喂下一轮 repair。`--guard` 时验证走共享 Guard Gateway（MCP 策略 + pre-shell-check + 审计）。 |
| CLI | 引擎 | `flow-kit runtime run/status/trace/list`；`run` 支持 `--run <id>` 续跑。 |

循环语义：
1. 组装上下文（goal、git status/head、AGENTS.md、历史步骤、上次验证输出）。
2. 派发 `step-N`（首步 implement，后续 repair）给外部执行器。
3. 累积 receipt usage（tokens/cost）、touchedFiles、evidence。
4. 若 receipt 拒绝/挂起 → blocked；若失败 → 下一轮 repair。
5. 若成功 → 跑验证；通过 → done；失败 → 下一轮 repair。
6. 步数 / token / 成本 / 墙钟任一超限 → stopped。

纪律：
- 引擎不调用模型 API；不复制宿主的工具微循环。
- 验证命令是用户显式提供的受控命令，不是任意 shell 字符串；复杂验证用包装脚本。
- 运行时状态只进 `.agents/cache/`，不写 manifest、不冒充证据。
- 不新增门禁机制行：它复用 `agent-executor` 与既有验证命令，是执行面能力，不是新门禁。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 保持纯控制面 | 零改动 | 循环、上下文、预算仍外置；任务靠人/宿主继续 | 无法回答“任务有没有跑完” |
| 直接 L3：引擎调模型 API | 最自主 | 模型 SDK/凭据/流式/多厂商适配；破坏零依赖 | 超出安装器边界，先做可交付层 |
| L2 混合（选定） | 引擎拥有宏循环，宿主做模型执行 | 单步内工具轨迹仍不可见；执行器只覆盖 3 个内置 CLI + 自定义命令 | 在自主性与边界之间取平衡 |
| 把 DAG 直接当运行时 | 复用现成编排 | DAG 是图执行，不是任务会话；缺少上下文/验证回流/续跑语义 | 职责不匹配 |

## 后果
- `flow-kit runtime run` 能在无人工逐步推动的情况下跑完“实现 → 验证失败 → 修复 → 验证通过”的闭环；模型步骤仍由宿主 CLI 承担。
- 续跑只恢复引擎宏状态；宿主 CLI 的会话上下文不恢复，靠 context 里的历史摘要补偿。
- 验证命令必须是可 tokenize 的单一命令；管道/重定向/`;` 会被拒绝，需包装脚本。
- 预算只统计 receipt 提供的 usage；宿主 CLI 若不上报 token，成本为 0，不能当作真实成本。
- 运行时不是 OS 沙箱；`--guard` 只让**引擎侧验证**走 Guard Gateway。宿主 CLI 单步内的工具微循环仍要靠 `install --guard-mcp --guard-strict` 或 hooks 收窄。
