---
状态: accepted
日期: 2026-12-12
主题: guarantee-matrix
---
# ADR — 保证矩阵：把「宿主能力差异」变成显式契约与安装期阻断
<!-- 本仓自用 ADR；对应 BACKLOG 面「AI-Native 差距」第一批第 1 项 -->

## 背景
现有 `doctor` 对宿主能力缺口（无 hooks、无 `modelField`、无 permissions）逐项打 advisory，`install --tier enterprise` 只对 `hardening.level: none` 拒装。结果是：同一个「写前拦截 / 命令拦截 / 只读复核」承诺，在 claude 上是机器门，在 trae 上只剩命令门，在 codex 上完全依赖文档约束；装户看到的只是零散 warning，没有一张「这个宿主到底兑现了哪些保证」的契约表。

`docs/AI_NATIVE_ENGINE_HANDBOOK.md` 把红线定义为不可自解的机器约束；`BACKLOG #35` 的 ADR 也确立了「显式高档承诺未兑现要阻断」的方向。继续把差异藏在 advisory 里，等于让「装到哪个宿主」决定承诺强度而不被告知。

## 决策
**进，窄化为「能力矩阵 + 按档位要求」两级语义**：

| 层 | 事实源 | 行为 |
|---|---|---|
| 能力矩阵 | `src/hosts/registry.mjs` 的 `hooks` / `permissions` / `agents.modelField` / `mcp` / `hardening` 字段，经 `src/install/guarantees.mjs` 派生 | `doctor --matrix` 输出 host × {write, shell, readonly, session, model, usage, mcp}；`--json` 带 `guarantees`。只读展示，不改宿主。 |
| 档位要求 | `REQUIRED_BY_TIER`：lean `[]`、standard `[write, shell]`、enterprise `[write, shell]` | standard 缺项 → install/doctor advisory；enterprise 缺项 → install 默认告警、doctor fail；`--require-guarantees` 才在安装期拒装。 |

纪律：
- 判定只读 registry 能力字段，禁按宿主名分支；新增宿主自动进入矩阵。
- `userHooks`（当前仅 codex：用户目录、PreToolUse 合并门、fail-open）**不计入** deterministic write/shell 能力；matrix 仍保留 `userHooks` 字段供 doctor 提示，但 enterprise 不把它当作可兑现的写前门。
- `write` / `shell` 的判据是「`hooks` 存在 + `PreToolUse` + 对应 matcher 存在」；`readonly` 由 write+shell 派生；`usage` 要求 `PostToolUse` + `agent` matcher；`session` 要求 `SessionStart`。这些是**能力**判据，不代表运行时一定已接线——已接线由 `doctor` 既有 hooks 对账负责。
- enterprise 的保证缺口默认只告警，由 doctor 在体检期 fail；`--require-guarantees` 复用既有「多宿主部分拒装 + 列明」语义：全部被拒才硬失败；部分被拒剔除后照装其余。
- 本决策不新增运行时门禁机制，不新增 `mechanism-registry` 行；它扩展的是既有 `BACKLOG #35` 的安装期/体检期语义。

## 备选与取舍
| 方案 | 关键取舍 | 风险 | 为什么没选 |
|---|---|---|---|
| 维持逐项 advisory | 零改动 | 承诺强度继续由宿主隐式决定；enterprise 在高风险宿主上静默降级 | 与「不静默」纪律冲突 |
| 所有档位缺项即拒装 | 字面最强 | codex / opencode / pi / cline / cursor / dsh / antigravity 常规档全部不可用；引擎门在关单路径仍执法，宿主前置拦截只是加强层 | 把加强层缺失升格为不可用，代价错配 |
| 矩阵 + 分档（选定） | 常规档可装、可解释；enterprise 默认告警、doctor fail，`--require-guarantees` 才拒装 | 默认安装可能带着缺口落地；由 doctor 阻断体检，团队可显式收紧 | 在「安装不被隐式阻断」与「缺口可见」之间取平衡 |

## 后果
- `install --tier enterprise` 在 trae / codeartsdoer / codex 上默认安装成功但会告警；`doctor` 会因缺 write/shell 判 fail。需要安装期硬拦的团队显式传 `--require-guarantees`。
- `doctor` 对 standard 装户新增「有 hooks 但缺 write matcher」的 advisory；对 enterprise 装户的缺项升级为 fail。
- 矩阵只表达「宿主能力」，不替代 `doctor` 的 hooks 接线对账；两者同时绿才代表保证已兑现。
- 后续若要补带外中介（MCP guard / 容器），矩阵中的 `-` 就是目标清单；本 ADR 不预设实现。
