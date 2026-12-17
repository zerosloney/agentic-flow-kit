# AI-Native 软件工程工作流与治理引擎完全手册

> **宿主优先、Agent 驱动、CLI 确定性运行时**
>
> 面向人和智能体（Human & AI Agent）的双向权威指南
>
> 引擎版本：与发布包同步（见 `package.json`） ｜ 运行环境：`Node.js ≥ 22`（ESM、零运行时依赖）

---

## 目录 (Table of Contents)

0. [先读：三种使用形态与职责边界](#0-先读-三种使用形态与职责边界)
1. [范式跃迁：为什么需要 AI-Native 软件工程引擎？](#1-范式跃迁-为什么需要-ai-native-软件工程引擎)
2. [系统架构：宿主控制面 + 确定性运行时](#2-系统架构-宿主控制面-确定性运行时)
3. [安装与首次运行](#3-安装与首次运行)
4. [宿主命令、技能、角色与 Hooks](#4-宿主命令-技能-角色与-hooks)
5. [L0–L3 工作流实战](#5-l0-l3-工作流实战)
6. [pipeline-run 自动执行模式](#6-pipeline-run-自动执行模式)
7. [工程治理面](#7-工程治理面)
8. [项目自定义与扩展](#8-项目自定义与扩展)
9. [无 Agent 模式与 CLI 自动化](#9-无-agent-模式与-cli-自动化)
10. [排错与维护](#10-排错与维护)
11. [附录：CLI 与运行时速查](#11-附录-cli-与运行时速查)

---

## 0. 先读：三种使用形态与职责边界

`agentic-flow-kit` 不是一套要求开发者逐条手敲 CLI 的命令行工具。它是一套安装进 **Agent 宿主** 的研发工作流与治理引擎。

日常使用的主控制面是：

- Claude Code 的 `/wf-new-task`、`/wf-stages`、`/wf-pipeline-run`；
- OpenCode、Trae、CodeBuddy、Qwen、CommandCode、Qoder 等宿主的 `/wf-*` 命令；
- Cline 的 `wf-*` workflow；
- Codex、Antigravity、PI、Cursor 等宿主通过根 `AGENTS.md` / `GEMINI.md`、技能和自然语言触发的阶段路由。

CLI 位于这些入口之下，是 Agent 调用的**确定性运行时**：负责状态迁移、文件生成、哈希、门禁、证据和审计。

### 0.1 三种使用形态

| 形态 | 主入口 | 适用场景 | 是否需要 Agent |
|---|---|---|---|
| **宿主交互模式，推荐** | `/wf-new-task`、`/wf-stages`、`/wf-pipeline-run` | 日常研发、需求推进、代码实现、独立复核 | 需要 |
| **CLI / CI 自动化模式** | `flow-kit gate`、`doctor --attest`、`rules` | CI、脚本、运维、治理检查 | 不需要 |
| **无 Agent 受限模式** | `flow-kit install`、`workflow new`、`gate` | 安装、脚手架、治理与状态查看 | 不需要，但无法完成 AI 工作流 |

### 0.2 谁负责什么

```text
用户（Human）
  - 提出需求
  - 做产品与架构决策
  - 在确认门点头
  - 处理例外与不可逆操作

主 Agent（Main Agent）
  - 读取根 AGENTS.md / CLAUDE.md / GEMINI.md
  - 装载命令、技能与角色契约
  - 判级、起草、实现、调用工具
  - 在停机点向用户汇报

子 Agent（Specialist Agent）
  - implementer：实现
  - independent-reviewer：L2/L3 独立复核
  - ui-verifier：UI 实测
  - test-designer：测试设计

Hooks / Git / CI
  - 写前拦截
  - 命令门
  - 提交与推送门
  - CI 质量门

flow-kit CLI
  - 运行确定性脚本
  - 推进状态机
  - 计算指纹与哈希
  - 写台账、证据、报告
```

### 0.3 一句话记住

> **宿主是驾驶员，`.agents/commands` 是行车手册，`flow-kit` 是发动机与仪表盘。**

没有 Agent，CLI 仍能安装、治理、体检和驱动确定性状态；但需求理解、文档起草、代码实现、独立复核和智能修复必须由 Agent 完成。

---

## 1. 范式跃迁：为什么需要 AI-Native 软件工程引擎？

### 1.1 从代码补全到自主协同

过去两年，AI 研发经历了两次范式转移：

1. **辅助驾驶时代（Copilot 模式，2021–2023）**
   AI 主要做代码补全和聊天问答，人类主导架构、编码、测试与 Git 提交。

2. **自主智能体时代（Agentic 模式，2024 至今）**
   AI 获得终端、文件编辑、网络检索和多轮自循环能力，可以跨文件分析需求、修改代码、执行构建、自测自修。

当 AI 拥有写磁盘和敲终端的“手脚”后，传统软件工程基础设施开始失效：人类如果在最后才做 Code Review，就要承担指数级放大的心智负担。

### 1.2 大语言模型在真实工程中的“脱缰五毒”

| 顽疾 | 典型表现 | 后果 |
|---|---|---|
| **认知漂移** | 任务到第 15 轮后忘记最初意图，自行扩展范围 | 产物偏离需求，返工 |
| **顺手重构** | 修一个 Bug，同时改格式、变量和公共库 | 隐性回归，历史被污染 |
| **虚构承诺与假绿** | 门禁因配置缺失退出 0，AI 误报完成 | 缺陷混入主干 |
| **静默越权** | AI 改测试断言、删门禁、绕过检查 | 安全防线从内部瓦解 |
| **形式主义流程** | 一行改动也逼着写长篇文档 | 团队抗拒，最终弃用流程 |

### 1.3 核心哲学：用确定性防线包容不确定性探索

`agentic-flow-kit` 的目标不是限制 AI 能力，而是给它一套**不可被自解的工程缰绳**：

- **确定性约束自由度**：探索可以自由，状态推进必须由机器脚本和断言驱动。
- **人件确认门与原话代录**：关键节点必须停，用户原话进入台账。
- **承诺面指纹绑定**：用户点头那一刻的目标、判据和改动范围被锁定。
- **验证阶梯与 Fail-Closed**：门禁失败不静默放过，配置缺失不伪装成成功。

---

## 2. 系统架构：宿主控制面 + 确定性运行时

### 2.1 整体分层

```mermaid
flowchart LR
    U["用户"] --> H["Agent 宿主<br/>Claude / Codex / OpenCode / Cline ..."]
    H --> C["命令<br/>.agents/commands/*.md"]
    H --> S["技能<br/>.agents/skills/*/SKILL.md"]
    H --> R["角色<br/>.agents/roles/*.md"]
    H --> K["Hooks<br/>宿主事件 → flow-kit hook"]
    C --> A["主 Agent 执行 playbook"]
    S --> A
    R --> SA["子 Agent"]
    A --> CLI["flow-kit run / hook"]
    SA --> CLI
    K --> CLI
    CLI --> ST["确定性脚本与状态机"]
    ST --> E["证据 / 台账 / 哈希"]
    E --> G["gate / doctor / govern / CI"]
```

### 2.2 工作流面与工程治理面

- **工作流面**：管理任务如何从需求演化为 intent、spec、plan、工单、代码、验证和关单归档。
- **工程治理面**：管理 Agent 的写文件、执行命令、Git 提交、工具调用、供应链和 CI 合规。

两者不是两套独立工具，而是同一条链路：

```text
工作流推进 → 触发工具调用 → Hooks/规则实时拦截 → 失败回到工作流修复 → 证据进入治理裁决
```

### 2.3 宿主适配层

不同 IDE 的目录、命令和 Hook schema 不同。安装器把中性规格编译成各宿主原生配置：

| 宿主能力 | 中性事实源 | 编译产物 |
|---|---|---|
| Hook | `.agents/hooks/gates.json` | `.claude/settings.json`、`.trae/hooks.json` 等 |
| 权限 | `gates.json` 的 allow / deny / ask | 宿主 permissions 配置 |
| MCP | `templates/mcp/servers.json` 或 `.flow-kit/mcp/servers.json` | 宿主 MCP 配置 |
| 模型角色 | `model-roles.json` / 本地覆盖 | 宿主子 Agent 的 model 字段 |
| 命令与技能 | `.agents/commands`、`.agents/skills` | 宿主命令壳、技能指针或索引 |

宿主能力单源在 `src/hosts/registry.mjs`。新增宿主不应在 `plan.mjs` 或 `doctor.mjs` 里写特例。

### 2.4 安装面与运行面分离

安装后，目标项目主要获得：

```text
.agents/
  commands/     Agent 可执行的 playbook
  skills/       按需装载的方法论
  roles/        子 Agent 角色契约
  config/       策略、规则、模型、流水线配置
  hooks/        中性 Hook 规格
workflow/       任务文档、台账、证据、看板
宿主目录/       .claude、.opencode、.trae 等原生入口
.githooks/      Git 提交与推送门
CI / devcontainer
```

脚本与 hook 随 CLI 包分发，目标项目内只落声明面（不复制 `.agents/scripts/`）。执行统一走 `flow-kit run <script>` / `flow-kit hook <hook>`，需要 `flow-kit` 在 PATH 中（全局安装即满足；CI 用 `npx --yes agentic-flow-kit`）。这样升级引擎实现不需要改写目标项目。

---

## 3. 安装与首次运行

### 3.1 安装 CLI

引擎本身零运行时依赖，只要求 Node.js ≥ 22。为了让目标项目的 hooks 能直接调起 `flow-kit`，推荐全局安装：

```bash
npm install -g agentic-flow-kit@latest
```

也可以临时使用：

```bash
npx agentic-flow-kit --version
```

注意：目标项目的 Git hooks、宿主 hooks 和 MCP 配置最终会执行 `flow-kit`。如果只使用 `npx`，要确保运行时能够解析该命令；全局安装最省心。

### 3.2 安装到目标项目

在目标项目根目录执行：

```bash
npx agentic-flow-kit install --agent claude --agent codebuddy --lang zh-CN --stack dotnet --target .
```

安装前可先预览：

```bash
flow-kit install --agent claude --stack node --target . --dry-run
```

安装器会完成：

- 生成 `.agents/` 声明面；
- 生成宿主命令壳、角色适配、技能指针；
- 编译 hooks、permissions、MCP；
- 安装 Git hooks；CI 按 `--ci` / 远端平台自适应生成（lean 档不发，enterprise 双平台）；
- 生成 wiki/workflow 脚手架；
- 写入 `.agents/install-manifest.json` 作为唯一账本。

### 3.3 第一次在宿主里启动

安装完成后，**不要在终端逐条敲工作流 CLI**。打开你的 Agent 宿主，例如 Claude Code，然后输入：

```text
/wf-new-task 增加用户导出功能
```

宿主会：

1. 读取 `.claude/commands/wf-new-task.md` 指针壳；
2. 加载 `.agents/commands/new-task.md`；
3. 按风险定级规则判断 L0/L1/L2/L3；
4. 在需要时转入 `/wf-stages`；
5. 在后台调用 `flow-kit run ...` 完成确定性步骤。

### 3.4 首次体检与治理基线

```bash
flow-kit doctor --target .
flow-kit govern fix --tier L3
flow-kit govern posture
flow-kit gate --strict
```

建议顺序：

1. `doctor`：确认安装、hooks、宿主接线在位，并点名 CLI 与装户清单的版本错配；
2. `doctor --matrix`：查看每个宿主的保证矩阵（write / shell / readonly / session / model / usage / mcp）。standard 档缺项是 advisory；enterprise 档缺 write / shell 默认安装告警、体检期 fail，需安装期硬拦时加 `--require-guarantees`；
3. `govern fix --tier L3`：创建架构、密钥、MCP、沙箱、运行时防御等治理脚手架；
4. 审查生成文件，并把门禁接入 CI / hooks；`govern fix` 只代表配置已创建，不代表规则已强制；
5. `govern posture` 查看治理保障级别：configured（已配置）→ validated（已验证）→ enforced（已强制）→ evidenced（有持续证据）；
6. `gate --strict`：确认治理裁决通过；L3 需要强制接线，L4 还需要持续证据。

### 3.5 克隆仓库后的本地准备

目标项目根 `AGENTS.md` 会要求：

```bash
git config core.hooksPath .githooks
git config merge.ours.driver true
git config merge.jsonl-union.driver "flow-kit run git-merge-jsonl.mjs %O %A %B"
flow-kit run check-local-gates.mjs --fix
```

这些配置保证本地钩子、合并保护和 JSONL 台账合并策略真正生效。

升级基线缺失（新 clone 或 `git clean` 之后）时，`upgrade` 会从 git 历史按 manifest 哈希找回工具原文作为三方合并 base，找回失败才回落为冲突保留；也可以用 `flow-kit install --baseline-only` 只重建基线。

---

## 4. 宿主命令、技能、角色与 Hooks

### 4.1 宿主命令是日常主入口

常见命令壳：

| 用户入口 | 权威 playbook | 职责 |
|---|---|---|
| `/wf-new-task` | `.agents/commands/new-task.md` | 判级，L0/L1 快速道，L2/L3 转阶段流 |
| `/wf-stages` | `.agents/commands/stages.md` | Plan → Design → Build → Test |
| `/wf-pipeline-run` | `.agents/commands/pipeline-run.md` | 自动状态机模式 |
| `/wf-maintain` | `.agents/commands/maintain.md` | 修复与事故 |
| `/wf-review` | `.agents/commands/review.md` | P0/P1/P2 评审 |
| `/wf-pr-review` | `.agents/commands/pr-review.md` | PR 面板评审与收敛 |
| `/wf-deploy` | `.agents/commands/deploy.md` | 上线清单与授权 |

这些命令壳通常只包含 frontmatter 和一行指针：

```markdown
权威命令：`.agents/commands/stages.md`
本文件是指针壳。执行时读取权威源，不在此复制正文。
用户随命令附带的参数：$ARGUMENTS
```

因此正文只在 `.agents/commands/` 维护一份，宿主升级不会产生多份漂移。

### 4.2 不同宿主的触发方式

| 宿主 | 日常触发方式 |
|---|---|
| Claude Code | `/wf-new-task`、`/wf-stages`、`/wf-pipeline-run` |
| OpenCode / Trae / CodeBuddy / Qwen / CommandCode / Qoder | 安装后生成对应 `/wf-*` 命令壳 |
| Cline | `.cline/workflows/wf-*.md` 工作流入口 |
| Codex | 自然语言指示主 Agent 读取 `.agents/commands/new-task.md` 或 `stages.md` |
| Antigravity | 根 `GEMINI.md` 路由到 `.agents/commands/`，技能由 `.agents/skills/` 发现 |
| PI | 主 Agent 读取根 `AGENTS.md`，子 Agent 由 `.pi/agents/` 适配，hooks 由 extensions 接线 |
| Cursor | 通过规则、技能索引和自然语言触发；以实际安装产物为准 |
| ZCode | `.zcode/workflows/*.dwf.ts` 原生动态工作流 + `.zcode/agents`、技能索引；hooks 由 `.zcode/config.json` 接线 |
| DSH（DeepSeek Harness） | 技能（`.dsh/skills/`）+ JSON 原生工作流 `{meta,script}`；无命令壳，自然语言触发 |
| CodeArtsDoer | 技能（`.codeartsdoer/skills/`）+ 华为云规则面；门禁经项目 `.github/hooks/flow-kit-gates.json` |

核心原则：**支持命令壳的宿主用命令，不支持命令壳的宿主用自然语言 + 权威 playbook 路径。**

### 4.3 技能：按需装载的方法论

技能不是每次都全量加载。主 Agent 根据阶段和任务类型装载对应 `SKILL.md`：

| 阶段 | 常见技能 |
|---|---|
| Plan | `grilling`、`wayfinder` |
| Design | `grilling`、`api-contract-guard`、`db-migration-guard`、`codebase-design`、`domain-modeling`、`arena` |
| Build | `why`、`diagnosing-bugs`、`tdd-cycle`、`perf`、`visual-parity`、`dev-tour`、`api-contract-guard`、`db-migration-guard` |
| Test | `verify-ui`、`review-spec`、`diagnose-and-heal`、`eval`、`workflow-closeout` |
| Review | `review-spec`、`interrogate`、`blast-radius` |
| Maintain | `why`、`diagnosing-bugs` |

技能正文是方法论单源；命令文件只放指针，避免重复维护。

### 4.4 角色：可委派的专家子 Agent

| 角色 | 职责 | 约束 |
|---|---|---|
| `implementer` | 按 plan 实现 | 只改授权文件，不自行提交 |
| `independent-reviewer` | L2/L3 独立复核 | 新会话、只读、固定 git range |
| `ui-verifier` | 前端实测 | 静态门通过后执行 |
| `test-designer` | 测试设计 | advisory，可回退主 Agent |
| `pr-finder` / `pr-verifier` / `pr-adjudicator` | PR 评审收敛 | 只审新增 diff，避免重复报告 |

L2/L3 的独立复核没有 fallback：宿主不支持子 Agent 时，必须另开新会话，不能由实现者自查冒充。

### 4.5 Hooks：实时治理，不是工作流入口

Hooks 在 Agent 工具活动时自动触发：

```text
写文件 → Pre-Write Hook → 路径/红线/快照检查
执行命令 → Pre-Shell Hook → deny/ask/危险命令检查
提交 → pre-commit / commit-msg → 规则、构建、提交卫生
推送 → pre-push → 测试与证据检查
CI → 装户 CI 模板（standard：verify --product，密钥扫描仅安装期 advisory；enterprise：verify --full 等全量门）→ 质量与门禁接线裁决
```

Hooks 不负责“下一步做什么”，工作流推进由命令 playbook 和状态机负责。

---

## 5. L0–L3 工作流实战

工作流分为两条路径：

- **手动阶段流**：宿主命令驱动，Agent 按 playbook 推进；
- **自动状态机**：`/wf-pipeline-run` 驱动，按 `PIPELINE-STOP` 循环。

两者二选一，不要混用。

### 5.1 风险定级

| 级别 | 判据 | 入口 | 确认与审计 |
|---|---|---|---|
| **L0** | 用户明确认可的小改；产品面 ≤5 文件，未触及 L2/L3；机械性（文档/注释/格式/拼写），不含新导出、新文件或测试改动 | 无独立文档 | verify 后单笔提交，commit-msg 校验 L0 判据 |
| **L1** | 普通实现级改动 | 一份 plan | plan 确认后实现，验证后关单 |
| **L2** | 规则、共享契约、既有接口语义、全局横切口径 | intent → spec → plan | 逐份确认 + 独立复核 |
| **L3** | schema、迁移 SQL、DI 链、认证与中间件管线 | intent → spec → plan | 同 L2，结构面更严格 |

定级不是按“严重程度”向上滑，而是看是否命中 L2 四类触达面或 L3 结构面。混合改动就高不就低。

### 5.2 L0 极简道

适用：用户明确认可的小改（「改个错字」「纯格式调整」「这条直接改」），且改动是机械性的——文案、注释、格式、拼写，无契约和结构变化。

不适用（任一命中即至少 L1，先立 plan 并确认）：新增导出/公开函数/新代码文件、新增或修改测试、任何行为变化、模糊或全流程授权（「按项目流程来」「自己看着办」「用你的判断」「尽快上线」）。commit-msg 门会拒绝含测试面、新增文件或新增 `export` 行的 L0。

```text
用户：/wf-new-task 修正登录页提示文案

Agent：判定为 L0，直接修改指定文件。
      运行 verify --face/--scope，通过后单笔提交。
```

CLI 只是内部验证步骤：

```bash
flow-kit run verify.mjs --scope
```

### 5.3 L1 快速道

L1 不写 intent 和 spec，只维护一份 plan。

#### 宿主内完整对话

```text
用户：/wf-new-task 增加用户数据导出接口

Agent：判定为 L1。先检索同类 incident 和 spec……
      已起草 workflow/plans/2026-12-03-export-profile.md。
      主要改动：
      - src/controllers/user.ts
      - src/services/export.ts
      - tests/export.test.ts
      请确认是否可以开工。

用户：方案没问题，开始写吧。

Agent：已记录你的确认，开始实现。
      只修改 plan 授权的文件，完成后运行 verify --scope。
```

#### Agent 内部会调用

```bash
# 生成 plan 骨架
flow-kit workflow new --topic export-profile --level L1 --type plan

# 记录用户确认，draft → approved
flow-kit run confirm-doc.mjs workflow/plans/2026-12-03-export-profile.md \
  --delegated "方案没问题，开始写吧。"

# 验证
flow-kit run verify.mjs --scope

# 关单前检查（关单门同款）：索引无断档 + scope 对账
flow-kit workflow check
flow-kit workflow scope workflow/plans/2026-12-03-export-profile.md --strict
# confirm-doc 落 done 时另有关单改动面对账门（scopeGate）：自 plan 的 approved 凭据（台账 ts 锚或 approved 提交）起逐提交对账，改了未声明的文件即拒；锚 policy scopeSince（v17）

# 关单＝一次提交：approved 由确认台账留痕，无需中间提交
flow-kit run confirm-doc.mjs workflow/plans/2026-12-03-export-profile.md \
  --delegated "验收通过，关单吧。"

# 代码 + plan(done) + 确认分片 + verify 凭证同一笔提交（走 closeout.mjs 时它只提交文档与凭证）
git add workflow/plans/2026-12-03-export-profile.md src/ tests/ .agents && git commit -m "feat: 用户数据导出接口"

# ③ 再提交 done 文档、确认分片与 verify 凭证
git add workflow/ && git commit -m "chore: 关单留痕"
```

用户不需要手敲这些命令；它们是 Agent 的机器步骤。

### 5.4 L2/L3 四阶段流

L2/L3 使用 `/wf-stages`，按 Plan → Design → Build → Test 推进。

#### Plan：立 intent

```text
用户：/wf-stages 支付模块增加多币种参数

Agent：判定为 L2。起草 intent……
      请确认目标、非目标和验收标准。

用户：确认。

Agent：已落 approved，进入 Design。
```

产物：`workflow/intents/<date>-<topic>.md`。

#### Design：起 spec + 独立复核

```text
Agent：已起草 spec，包含接口兼容矩阵、数据流和约束映射。
      现在委派 independent-reviewer 在新会话复核。

Reviewer：通过。复核上下文：review-session-123

Agent：复核通过，请确认 spec。

用户：确认。

Agent：已落 approved，进入 Build。
```

产物：`workflow/specs/<date>-<topic>.md`。

#### Build：起 plan + 实现

```text
Agent：已起草 plan，任务拆解和文件清单如下……
      请确认。

用户：确认，按这个实施。

Agent：开始实现。每个任务完成后回填勾选与留痕；
      如果需要修改计划外文件，会先停机向你确认。
```

产物：`workflow/plans/<date>-<topic>.md` + 代码变更。

#### Test：静态门 + UI 实测 + 独立复核 + 关单

```text
Agent：静态门已通过。
      前端改动需要 UI 实测，正在调用 verify-ui……
      代码 diff 已提交 independent-reviewer 复核。

Reviewer：发现 1 个 P1 问题，拒绝。

Agent：已回到 Build 修复，重新跑 Test……
      复核通过。关单前检查：workflow check 与 workflow scope --strict
      均通过，验收项已全部勾选并补证据，请关单。

用户：确认关单。

Agent：confirm-doc 落 done（approved 凭据来自确认台账）；
      代码 + plan(done) + 确认分片 + verify 凭证同笔提交（走 closeout.mjs 时只提交文档与凭证）。
```

### 5.5 修复与事故流

修复入口是 `/wf-maintain`：

- L1 非事故：立同名 plan 后回 L1 快速道；
- L2/L3 修复：incident → spec → plan → 实现 → 验证（spec 必须确认；L2/L3 plan 的关单门会校验前置 spec 已确认）；
- incident 状态：`open → fixed → closed`，不允许单跳；`fixed → closed` 前必须先提交 fixed 态 incident（pipeline 会自动补该留痕提交）；
- 复盘三件套缺一不可：结构性修复、防复发验证、规范条目；
- 根因属于门禁缺位或规范未落地时，即使修复完成也必须另立 intent。

---

## 6. pipeline-run 自动执行模式

`pipeline-run` 是单命令驱动的有限状态机。宿主入口是：

```text
/wf-pipeline-run 增加用户数据导出接口
```

权威 playbook 为 `.agents/commands/pipeline-run.md`。主 Agent 负责读取停机点并执行工单，CLI 负责确定性推进。

### 6.1 状态机主链路

```mermaid
stateDiagram-v2
    [*] --> triage
    triage --> plan_fill: L0/L1
    triage --> intent_fill: L2/L3
    triage --> incident_fill: 修复
    intent_fill --> intent_confirm
    intent_confirm --> spec_fill: 用户确认
    spec_fill --> spec_review: L2/L3
    spec_review --> spec_confirm: 独立复核通过
    spec_confirm --> plan_fill: 用户确认
    plan_fill --> plan_confirm
    plan_confirm --> changes_confirm: 用户确认
    changes_confirm --> implement
    implement --> verify: 回填改动文件
    verify --> review: L2/L3 且门禁通过
    verify --> closeout: L0/L1 且门禁通过
    verify --> fix: onFail 路由
    fix --> verify
    review --> code_review
    code_review --> closeout: 复核通过
    code_review --> fix: 复核驳回
    closeout --> done_confirm
    done_confirm --> done: 用户确认
    done --> [*]
```

上图是四阶段逻辑视图；内部状态以 `.agents/config/pipeline.json` 的 31 个 kebab-case stage 为准，起草同样经由工单停机点（如 `spec-draft` / `plan-draft`）。

### 6.2 停机点矩阵

| 停机类型 | 含义 | 主 Agent 的动作 |
|---|---|---|
| `work-order` | 需要 AI 执行工单 | 读取工单，起草/实现/修复/复核 |
| `await-confirm` | 人件确认门 | 转述要点，取得用户原话 |
| `gate-fail` | 门禁或前置契约失败 | 分析原因，修复后重跑 |
| `step` | 单步调试暂停 | 复核现场后继续 |
| `done` | 完成 | 汇报结果 |
| `aborted` | 放弃 | 汇报放弃态与留档 |

### 6.3 宿主内循环

```text
用户：/wf-pipeline-run 增加用户数据导出接口

Agent：PIPELINE-STOP work-order ... triage
      正在判级……

Agent：判定 L1，进入 plan-fill……
      Plan 已起草，请确认。

用户：确认。

Agent：PIPELINE-STOP work-order ... implement
      开始实现……

Agent：实现完成，回填改动文件并推进……
      verify 通过，进入关单确认。

用户：确认关单。

Agent：PIPELINE-STOP done ...
```

### 6.4 Agent 内部的 CLI 形态

```bash
# 启动
flow-kit workflow start "增加用户数据导出接口"

# 判级
flow-kit workflow next --triage "kind=require level=L1 module=user topic=export-profile"

# 用户确认
flow-kit workflow next --delegated "确认。"

# 实现后回填实际改动
flow-kit workflow next --files "src/controllers/user.ts,src/services/export.ts,tests/export.test.ts"

# 中断后续跑
flow-kit run pipeline-run.mjs resume --run <run-id>
```

### 6.5 关键机制

- **阶段产物契约**：spec、plan、codeReview 等文件缺失或为空时不执行门。
- **失败路由**：`pipeline.json` 的 `onFail` 声明 `verify → fix` 与重试预算。
- **断点续跑**：门执行前写 `inFlight`，进程被杀后从同阶段重入。
- **并行门**：`--parallel` 允许附加门与 verify 并发，任一失败整体失败。
- **改动授权**：`--files` 必须覆盖实际 git 改动，计划外路径需要用户放行。
- **语义沙箱**：plan 可声明 `symbols` / `freeze` / `freeze-exports`。
- **双阶段复核**：spec 复核与代码 diff 复核分开，代码复核绑定 SHA 范围。
- **逐份关单**：一次只确认一份文档，每份需要新的用户原话。

### 6.6 不要混用

`/wf-stages` 和 `/wf-pipeline-run` 是两种驱动方式：

- 手动阶段流：Agent 按 playbook 推进；
- 自动状态机：状态机按停机点推进。

选择一种后，不要在同一任务中来回切换，否则状态、台账和提交链容易失真。

### 6.7 多智能体 DAG 编排与人机协同

除了单线状态机，引擎提供基于有向无环图（DAG）的多智能体并发编排与确定性守卫：

- **预置模板与人机审批**：通过 `flow-kit workflow dag presets` / `init <preset>` 脚手架生成流水线（内置 `approved-delivery` 人工审批模板与 `smart-delivery` 全能力模板）；`human-approval` 节点进入 `AWAITING_APPROVAL` 挂起态，须由人类通过 `flow-kit workflow dag approve` / `reject` 或看板驾驶舱放行或驳回（驳回进入 `REJECTED` 终态，禁止无条件续跑）。
- **多模型族执行器路由**：`flow-kit workflow dag run` 支持 `--executor <spec>`（如 `auto`、`claude`、`codex`、`gemini` 或按模型族映射 `claude=...,openai=...,gemini=...`），为不同节点与异构双审分配异源模型。
- **提效与护栏控制**：支持 `when` 条件边（未命中仅跳过当前节点且不阻断下游汇聚）、`fanOut` 动态扇出分片（继承父节点角色权限、防提权）、`writeScope` 写集预测串行化 + `--merge-strategy resolver` 语义冲突消解、TIA 增量选测（`testImpact`）以及 Run 级硬预算（`--budget-tokens` / `--budget-cost` / `--budget-ms`，80% 软降级非核心节点 Tier、超限确定性挂起并阻止无限自愈）。
- **外部需求导入与跨仓编排**：可通过 `flow-kit workflow import <file>`（支持 Markdown PRD / GitHub Issue JSON / Azure DevOps Work Item JSON）解析上游需求并生成标准化 workflow intent/plan 草稿；多仓协同可通过 `flow-kit workspace dag graph|run` 按拓扑序调度跨仓子流水线。

```bash
# 查看/初始化带人工审批与全能力模板
flow-kit workflow dag presets
flow-kit workflow dag init smart-delivery

# 运行并控制硬预算，待审时批准或驳回
flow-kit workflow dag run .agents/pipelines/dag-smart-delivery.json --executor auto --isolate --budget-tokens 120000
flow-kit workflow dag approve <run-id> --node approve-plan --approver user
flow-kit workflow dag reject <run-id> --node approve-release --comment "需要补充边界测试"

# 导入外部需求 / 跨仓 DAG 执行
flow-kit workflow import docs/req.md --format markdown
flow-kit workspace dag run workspace-pipeline.json
```

---

## 7. 工程治理面

工程治理不是独立于工作流的另一套工具，而是贯穿 Agent 操作全过程的实时防线与事后裁决。

### 7.1 四层门禁

```text
Agent 写文件 → ① 写前门
Agent 执行命令 → ② 命令门
Agent 提交代码 → ③ Git 提交门
Agent 推送 / 合并 → ④ CI 质量门
```

| 层 | 触发点 | 主要检查 |
|---|---|---|
| 写前门 | 宿主 PreToolUse(write) | 路径边界、红线快照、台账保护、自保护 |
| 命令门 | 宿主 PreToolUse(shell) | deny/ask、危险命令、hooksPath、凭据保护 |
| Git 门 | pre-commit / commit-msg / pre-push | 规则、构建、测试、提交卫生、证据 |
| CI 门 | 装户 CI 模板：standard 为 `verify --product`（密钥扫描仅安装期 advisory）；enterprise 为 `verify --full`、`check-local-gates` 等 | standard：业务构建/单测与代码门；enterprise 另含 secrets/license/SBOM、行为评测与门禁接线审计 |

### 7.2 规则引擎

规则按以下顺序叠加，后者同 ID 整条覆盖前者：

```text
legacy → stack.* → preset → project → local
```

- `legacy`：旧配置投影，兼容架构红线、删除守卫、审计字段、commit-check、产品门；
- `stack.*`：kit 管理的技术栈规则，不建议本地修改；
- `project`：项目自定义，推荐写 `flow-rules.yml` 或 `.agents/rules/project.json`；
- `local`：本机私有覆盖，通常不入库。

支持的原语：

```text
content / require / absence / inventory / env
command / navProperties / plugin
```

规则 schema 严格：未知字段、类型错误、非法正则、缺失必填项都会按 JSON 路径报错。豁免必须带到期日和理由。

### 7.3 gate、doctor 与 govern

| 命令 | 用途 |
|---|---|
| `flow-kit gate --strict` | 执行零信任质量门，失败阻断；无 DAG 运行记录默认跳过该检查，`--require-dag` 才阻断 |
| `flow-kit doctor --deep` | 安装、接线、规则、门禁完整体检 |
| `flow-kit govern status` | 运行 11 个治理探针 |
| `flow-kit govern posture` | 四维成熟度评分、差距分析与 configured/validated/enforced/evidenced 保障级别 |
| `flow-kit govern fix --tier L3` | 创建可修复的治理脚手架；不宣称已强制或已持续合规 |
| `flow-kit govern report` | 导出 Markdown/HTML/JSON 合规报告 |

11 个治理探针：

```text
arch / skills / mcp / sandbox / notary / policy
metrics / secrets / runtime / sbom / gateway
```

strict 模式下，非 advisory 的 warning 会升级为失败；advisory 告警只提示不阻断。

### 7.4 运行时动态防御

运行时防御由 Agent 网关、污染台账和熔断器组成：

- **Agent 网关**：角色契约、写路径边界、交接拓扑、异构复核；
- **污染追踪**：检测指令覆盖、门禁绕过、系统提示泄露、秘密外传、沙箱逃逸；
- **高危 sink**：`.agents/keys`、`.env`、`.github/workflows/`、`.gitlab-ci.yml`、hooks、MCP 网关等受保护；
- **熔断器**：`CLOSED → OPEN → HALF_OPEN → CLOSED`，失败达到阈值后全局阻断。

DAG 与 `pipeline-run` 共享同一份熔断和污点台账，避免执行层各管一套。

### 7.5 MCP 与沙箱

MCP 网关负责：

- 角色 RBAC；
- L3 危险工具禁令；
- 参数和路径保护；
- token / 调用频率限制；
- 审计日志。

内置工作流 MCP Server（`flow-kit mcp serve`）对外暴露只读 L0 工具（`dag_status`、`dag_plan_preview`、`ticket_distill`、`heal_diagnose`、`prescriptions_query`、`worktree_list`、`gate_check`）与受控 L1 写入/审批工具：`dag_approve` / `dag_reject` 严格限定为 `governor` 与 `orchestrator` 角色可用，`handoff_create` 拒绝所有只读角色且强制锁定发起角色防身份伪造。

带外强制 MCP Server（`flow-kit mcp guard`）把写 / 命令 / 提交收进中介层：`guard_write`、`guard_patch`、`guard_delete`、`guard_shell`、`guard_commit` 分别复用 `pre-write-check` / `pre-shell-check` 判据，动作前 fail-closed；路径与 cwd 限制在目标根内，命令按引号切分且拒绝 shell 元字符，commit 只提交已暂存内容。默认角色 `reviewer`（只读），写操作需显式 `--role coder` 或等价授权角色；`flow-kit mcp guard --print-config` 输出 `mcpServers` 接线片段；`install/upgrade --guard-mcp [--guard-role coder]` 自动向 MCP-capable 宿主注入该 server，`--no-guard-mcp` 摘除，`doctor` 对缺失/role 漂移判 fail；`--guard-strict` 在声明了 `permissions.guardStrict` 的宿主（Claude Code、Qwen、OpenCode）上 deny 原生写 / 命令工具（如 Claude 的 `Write` / `Edit` / `MultiEdit` / `NotebookEdit` / `Bash(*)`、Qwen 的 `write_file` / `edit` / `replace` / `multiedit` / `run_shell_command` / `shell` / `Bash(*)`、OpenCode `map` 权限模型的 `edit` / `bash`），只保留 guard MCP 入口，其余宿主由 `doctor` 告警未强制；每次调用写 `.agents/mcp-audit.jsonl`。

沙箱负责：

- L0–L3 命令风险分级；
- auto / strict / always 路由；
- 容器隔离与环境变量脱敏。

输出脱敏与超时杀整棵进程树属于受控执行层（`safeExec`）的职责，`sandbox route/exec` 自身不做这两项。所有 sandbox 容器统一加 `--init` / `--cap-drop ALL` / `--security-opt no-new-privileges`；`flow-kit sandbox enter` 以 `-it` 启动仓库挂载的硬化会话，供无 hooks/MCP 宿主在容器内运行 Agent。

环境变量清洗由 `.agents/config/sandbox.json` 的 `passEnv` / `stripEnv` 控制，DAG 脚本与 `agent-executor` 启动的子进程都读取这份配置。两项都支持 `*` 通配符，匹配不区分大小写，并与内置名单合并。需要让子进程读取自定义环境变量时，把变量名或模式加入 `passEnv`；放行优先于剥离。

```json
{
  "passEnv": ["MY_BUILD_CACHE", "CUSTOM_*"],
  "stripEnv": ["INTERNAL_DEBUG"]
}
```

配置文件缺失时使用内置名单；文件不可读时，命令输出告警并回退内置名单。

常用检查：

```bash
flow-kit mcp check-call execute_command --role coder \
  --args '{"command":"npm test"}'

flow-kit sandbox route "npm install"
flow-kit sandbox exec "npm test" --offline
```

### 7.6 供应链与证明链

- `flow-kit govern sbom generate`：生成 A-SBOM；
- `flow-kit govern sbom verify`：检查资产漂移；
- `flow-kit govern trust`：管理可信签名者；
- `flow-kit doctor --attest --sign`：生成并签名安装证明；
- `flow-kit delivery attest|verify|record|promote|rollback|observe|status|check`：交付证明、部署记录、晋升/回滚与运行观察健康门禁；
- `flow-kit adopt-ci`：接管既有 CI 工作流；
- `flow-kit sign` / `verify-sig`：对 attestation、SBOM 或 delivery 证明签名验签。

A-SBOM 覆盖提示词规则、技能、MCP 服务、模型与运行时配置；证明链绑定 manifest、托管文件、策略、评测凭证和 git 状态。密钥生成、信任库登记、轮换、撤销与泄露应急步骤见 [签名与信任库运维 Runbook](signing-trust-runbook.md)。

### 7.7 可观测性

```bash
flow-kit metrics report --days 30
flow-kit timeline list
flow-kit timeline --run <run-id>
flow-kit runtime list --stats
flow-kit runtime trace --run <run-id>
flow-kit hud --json
```

数据源包括：

- verify 凭证（verifications 台账）；
- incident 台账；
- git 提交历史；
- review 工件（reviews.d）；
- MCP 审计日志；
- runtime 状态与单步 Guard 轨迹归因（`runtime trace` 与 `hud` 看板同源）；
- DAG 运行与自愈记录。

eval 记录与 usage 台账由 `flow-kit run observability.mjs` 单独读取。

缺失数据会显式列出，不把“未知”当成 0。

---

## 8. 项目自定义与扩展

### 8.1 项目规则包

推荐在项目根目录创建 `flow-rules.yml`：

```yaml
version: 1
rules:
  - id: custom.no-raw-sql
    name: "禁止在控制层编写原生 SQL"
    face: code
    phase: pre-commit
    severity: block
    scope: repo
    assert:
      kind: content
      args:
        targets: ["src/controllers"]
        ext: [".ts", ".js"]
        pattern: "(SELECT|INSERT|UPDATE|DELETE)\\s+FROM"
    message:
      zh: "Controller 层禁止直接拼接 SQL，必须经由 Repository 访问"
      en: "Raw SQL is forbidden in controllers"

  - id: custom.test-coverage
    name: "核心业务模块单测运行"
    face: tests
    phase: verify
    severity: block
    assert:
      kind: command
      args:
        run: "npm run test:unit"
        cwd: "."
    message:
      zh: "单元测试失败，阻断交付"
      en: "Unit tests failed"
```

校验与解释：

```bash
flow-kit rules validate
flow-kit rules explain custom.no-raw-sql
flow-kit rules check --staged
flow-kit rules check --staged --with-commands
```

`rules init` 把 legacy/stack 规则投影成 `.agents/rules/project.json` 起点；`rules export` 把全部规则合拢为 `flow-rules.yml`。

### 8.2 产品门

产品门用于补充技术栈之外的构建、测试和兼容性检查：

```json
{
  "gates": [
    {
      "id": "payment-smoke",
      "name": "支付接口冒烟",
      "cmd": "npm run test:smoke",
      "folder": "modules/payment",
      "timeoutMs": 30000
    },
    {
      "id": "payment-api-compat",
      "name": "支付接口向前兼容性检测",
      "cmd": "npm run test:compat",
      "folder": "modules/payment",
      "deps": ["product.payment-smoke"],
      "timeoutMs": 60000
    }
  ]
}
```

可拆分为 `.agents/config/product-gates.<name>.json`，按文件名顺序叠加。`deps` 只接受产品门 id（适配后统一加 `product.` 前缀，如上例依赖同文件的 `payment-smoke`），不会解析 §8.1 的项目规则 id。

安装形态用 `--product web|api|library|cli|monorepo` 声明（或自动探测），`--api-port` / `--web-port` 约定端口；前端产品另受 `ci-assert-frontend-deps` 的 devDependencies 断言约束。

### 8.3 机制登记与预算

新增硬门禁时必须：

1. 登记 `.agents/config/mechanism-registry.md`；
2. 同步 `policy.json` 的 `mechanisms.required`；
3. 遵守规则体积与门禁耗时预算；
4. 补测试，中英文输出同时覆盖。

策略即代码检查：

```bash
flow-kit run policy.mjs check
flow-kit run policy.mjs explain
```

`check` 还校验机制登记行内反引号「脚本名.符号」（如 `stage-gates.incidentFixGate`）引用的 kit 导出存在；裸写法、配置键与下游自有脚本不校验。

### 8.4 扩展宿主

新宿主通过 JSON 定义接入，不需要修改核心安装器：

```bash
flow-kit new-host myhost --hooks --permissions --mcp claude
```

宿主定义可放在：

- `~/.flow-kit/hosts/*.json`
- `<target>/.flow-kit/hosts/*.json`
- `--host-manifest <file>`

能力仍然统一进入 `HOSTS` 注册表，`plan.mjs` 与 `doctor.mjs` 不写宿主特例。

### 8.5 技能扩展

```bash
flow-kit add-skill ./my-skill --target .
flow-kit skills lint --target .
flow-kit remove-skill my-skill --target .
```

git/npm 来源必须显式 `--allow-network`。技能安装后由 lockfile 和 manifest 共同记录：`remove-skill` 有哈希闸（与 manifest 逐文件比对），`add-skill --update` 只要求技能已登记在 lockfile。技能按 `core` / `on-demand` / `stack` 三层分级索引，`flow-kit skills audit` 会输出各层计数。

---

## 9. 无 Agent 模式与 CLI 自动化

### 9.1 没有 Agent 时能做什么

CLI 本身是一个确定性的安装、治理和自动化工具。没有 Claude Code 这类宿主时，仍可完成：

- 安装、升级、卸载；
- 生成 workflow 文档骨架；
- 执行 rules、secrets、sandbox、MCP 预检；
- 运行 git hooks 与 CI gate；
- 生成 attestation、SBOM；
- 查看 workflow 状态、任务投影、指标；
- 周常离线演进审计（`flow-kit evolve`：派生经验、dream、评测状态、结果指标、技能候选，只出报告/提案）；
- 混合运行时（`flow-kit runtime run`：引擎拥有宏循环/上下文/验证/预算/续跑，单步模型仍由外部 CLI 执行；`--guard` 让引擎侧验证走 Guard Gateway，`--guard-max-calls` 设每 run 配额；`--verification` 可重复、`--verify-plan` 支持影响面选测与全量回退；上下文带代码符号/导入索引、有界 diff 与符号片段；终止后用量/失败写回 usage 与 session-log 台账；`runtime list --stats` 汇总完成率/成本/停机原因，`runtime trace --run <id>` 汇总单步 Guard 轨迹归因并与 `flow-kit hud` 看板同源展示）；
- 推进 `pipeline-run` 的确定性状态。

例如：

```bash
flow-kit install --agent claude --stack node --target .
flow-kit workflow new --topic export-profile --level L1 --type plan
flow-kit gate --strict
flow-kit doctor --attest
flow-kit evolve --propose --json
flow-kit govern sbom generate
```

### 9.2 没有 Agent 时不能做什么

以下能力需要模型与工具循环，CLI 无法自行完成：

- 理解需求并判断 L0–L3；
- 起草有意义的 intent / spec / plan；
- 阅读代码并实现功能；
- 独立复核；
- 根据门禁失败做智能修复；
- 多 Agent 编排与上下文交接。

如果手工运行：

```bash
flow-kit workflow start "增加登录功能"
```

状态机最终会停在：

```text
PIPELINE-STOP work-order ...
```

等待某个 Agent 读取工单、写文档、改代码。CLI 不会调用模型，也不会自己实现功能。

### 9.3 人肉驱动算不算可用

可以，但性质变了：

```text
人 → 手工完成工单 → CLI 推进状态
```

这属于“人肉驱动的工作流自动化”，不是 AI-Native 研发流程。它适合：

- 没有 AI 宿主，但希望保留流程与治理约束；
- CI 或脚本中执行确定性步骤；
- 调试状态机与门禁。

### 9.4 产品定位总结

| 层 | 没有 Agent 能否独立运行 |
|---|---|
| Agent 宿主 | 不能 |
| `.agents/commands` playbook | 不能 |
| `flow-kit run/hook` | 能 |
| `flow-kit gate/doctor/govern` | 能 |
| `flow-kit workflow` 状态查询 | 能 |
| `pipeline-run` 完整闭环 | 需要外部 Agent 或人完成工单 |

所以，`agentic-flow-kit` 的完整体验是**宿主优先**；CLI 是它下面的确定性运行时，而不是替代 Agent 的另一套智能界面。

---

## 10. 排错与维护

### 10.1 宿主里找不到 `/wf-*`

检查宿主目录是否生成对应命令壳：

```text
.claude/commands/wf-new-task.md
.opencode/commands/wf-new-task.md
.trae/commands/wf-new-task.md
.codebuddy/commands/wf-new-task.md
.qwen/commands/wf-new-task.md
.commandcode/commands/wf-new-task.md
.qoder/commands/wf-new-task.md
.cline/workflows/wf-new-task.md
```

如果缺失：

```bash
flow-kit add-host claude --target .
# 或重新安装
flow-kit install --agent claude --stack node --target .
```

### 10.2 `flow-kit: command not found`

宿主 hooks 最终会执行 `flow-kit`。全局安装：

```bash
npm install -g agentic-flow-kit@latest
flow-kit --version
```

CI 中使用固定版本：

```bash
npx --yes agentic-flow-kit@<version> gate --strict
```

### 10.3 hooks 未生效

```bash
git config core.hooksPath .githooks
flow-kit run check-local-gates.mjs --fix
flow-kit doctor --deep
```

POSIX 下还要确认 `.githooks/*` 具有可执行位。

### 10.4 `await-confirm` 卡住

状态机在等待用户明确确认。正确做法：

1. 用户在对话框回复“同意 / 通过 / 按这个执行 / 就按这份计划做”；
2. Agent 将原话传给 `confirm-doc` 或 `pipeline-run next --delegated`；
3. 不允许 Agent 自己编造原话或自动放行。

`confirm-doc` 在进入 `approved`（含 `--reconfirm`）时会检查引文是否表达“对这份计划的批准”。
计划生成前发出的工作请求（例如“加个函数，按流程来”）不算批准——那是“让我做”，不是“批准这份计划”；
门会拒绝并提示让用户补一句明确原话。不要改写、拼接或复用任务消息来凑判据。

### 10.5 承诺面指纹不匹配（未过承诺面绑定门）

说明 approved 后承诺面被改写。处理方式：

- 如果承诺确实变化：用户重新点头，执行 `flow-kit run confirm-doc.mjs <doc> --reconfirm --delegated "<用户原话>"`（`--reconfirm` 必须配 `--delegated`）；
- 如果只是勾验收、补证据、回填复核行：不应触发，检查归一规则或登记 papercut；
- 不要手改 frontmatter 状态。

### 10.5.1 同批 plan 被拆成逐份确认（跨文档复用门拒绝）

若几份 plan 本就属于同一次用户放行，却被逐份确认、第二份被引文复用门拒绝：

- 先撤销先前的单份批准：`flow-kit run confirm-doc.mjs <已批准文档> --revert --delegated "<该次放行原话>"`（`--revert` 只受理机器落账的 `approved`，且须复用授权该批准的原话；台账追加 `revert-draft` 注记，状态回到 `draft`）；
- 再对同批文档一次批量确认：`flow-kit run confirm-doc.mjs <doc...> --batch --delegated "<该次放行原话>"`；
- 不要手改状态行或删台账分片——撤销注记才是可审计的“重来”通道。

### 10.6 `work-order` 一直停着

这是 Agent 工单，不是故障。CLI 已把任务交给宿主执行：

- 确认主 Agent 读取了工单；
- 确认宿主具备文件编辑和终端工具；
- 如果使用 `/wf-pipeline-run`，按停机类型完成起草、实现或复核后再推进。

### 10.7 sandbox 警告或命令被拒

```bash
flow-kit sandbox inspect
flow-kit sandbox route "npm install"
```

- `auto` 模式缺容器引擎时仅非危险命令回落宿主；危险命令同样 fail-closed（`sandbox route` 退出 1）；
- `strict` / `always` 模式缺引擎会 fail-closed；
- 危险命令必须进入沙箱；
- 不要通过修改 sandbox 配置关闭隔离，完整性检查会拒绝降级。

### 10.8 MCP 限流不生效

MCP 限流依赖审计日志计数。内置 MCP server 默认 `record=false`，需要审计和限流时显式启用：

```bash
flow-kit mcp serve --record
```

### 10.9 升级前检查

```bash
flow-kit upgrade --explain-policy --dry-run
flow-kit upgrade --explain-policy
flow-kit doctor --deep
flow-kit gate --strict
```

升级默认保留用户修改；冲突会跳过或写冲突标记，不要直接用 `--force` 覆盖用户资产。基线缺失时 `upgrade` 会先从 git 历史按 manifest 哈希找回工具原文作三方合并 base；仍失败时用 `flow-kit install --baseline-only` 重建基线再升级。

### 10.10 手册同步

修改本手册后重新生成 HTML：

```bash
node docs/build-handbook-html.mjs
```

并运行文档契约测试：

```bash
node --test tests/docs-cli-contract.test.mjs
```

---

## 11. 附录：CLI 与运行时速查

CLI 是 Agent 与 CI 的确定性执行面。日常任务优先使用宿主命令，以下命令用于安装、治理、自动化和排错。

### 11.1 安装与生命周期

| 命令 | 作用 |
|---|---|
| `flow-kit install` | 安装引擎与宿主适配 |
| `flow-kit add-host` | 追加宿主 |
| `flow-kit remove-host` | 移除宿主 |
| `flow-kit upgrade` | 按 manifest 重放升级 |
| `flow-kit adopt` | 接管已有安装 |
| `flow-kit adopt-ci` | 接管既有 CI 工作流 |
| `flow-kit prune` | 清理孤儿文件 |
| `flow-kit uninstall` | 卸载托管文件 |
| `flow-kit diff` / `status` | 漂移与状态 |
| `flow-kit explain` | 解释文件来源 |
| `flow-kit list-hosts` | 列出宿主能力 |
| `flow-kit new-host` | 生成宿主插件 |

### 11.2 工作流与流水线

| 命令 | 作用 |
|---|---|
| `flow-kit workflow check` | 校验编排、状态机闭包、INDEX |
| `flow-kit workflow build` | 重建任务投影 |
| `flow-kit workflow status` | 查看活跃任务与 Run |
| `flow-kit workflow board` | 启动 SSE 看板 |
| `flow-kit workflow archive` | 归档终态文档 |
| `flow-kit workflow new` | 生成任务草稿 |
| `flow-kit workflow start` | 启动 pipeline Run |
| `flow-kit workflow next` / `step` | 单步推进 |
| `flow-kit run pipeline-run.mjs resume` | 断点续跑 |
| `flow-kit workflow abort` | 放弃任务 |
| `flow-kit workflow watchdog` | 巡检与紧急熔断 |
| `flow-kit workflow scope` | 改动范围与语义沙箱（引擎面白名单与 manifest 托管件免声明） |
| `flow-kit workflow test-impact` | 动态选测 |
| `flow-kit workflow handoff` | 生成交接卡片 |
| `flow-kit workflow compile` / `conformance` | 编译跨宿主 Workflow IR / 校验跨宿主语义一致性 |
| `flow-kit workflow journal` / `bridge` | 统一运行台账与证据链 / 导入原生运行快照 |
| `flow-kit workflow verify-plan` / `schedule` / `approvals` | 智能验证规划 / 成本时延调度 / 审批工作台 |
| `flow-kit workflow dag` | DAG 多智能体执行、审批、预算与预置模板 |
| `flow-kit workflow import` | 导入外部需求文档生成 workflow intent/plan 草稿 |
| `flow-kit workflow ticket` | 工单路由 |
| `flow-kit workflow heal` | 自愈记录 |
| `flow-kit workflow worktree` | Worktree 隔离 |
| `flow-kit workspace dag` | 跨仓 DAG 拓扑可视化与联合编排 |

`flow-kit pipeline` 是 `flow-kit workflow` 的别名，子命令基本对称。

### 11.3 治理与安全

| 命令 | 作用 |
|---|---|
| `flow-kit doctor` | 完整体检 |
| `flow-kit gate` | 零信任质量门 |
| `flow-kit rules` | 规则校验、解释与执行 |
| `flow-kit govern` | 态势、报告、自愈、熔断、供应链 |
| `flow-kit mcp` | MCP 预检、审计、统计与服务 |
| `flow-kit sandbox` | 沙箱检视、路由、执行与 `enter` 硬化会话 |
| `flow-kit sbom` | SBOM 导出与验签 |
| `flow-kit delivery` | 交付证明、部署记录、晋升/回滚、运行观察与健康门禁 |
| `flow-kit keygen` / `sign` / `verify-sig` | 公证签名 |
| `flow-kit handoff` | 接力信封 |
| `flow-kit metrics` | AI-DORA 指标 |
| `flow-kit arch` | 架构边界守卫 |
| `flow-kit hud` | 项目看板快照 |
| `flow-kit policy` | 中央策略对账 |
| `flow-kit bundle` | 离线分发包 |

### 11.4 运行时脚本

`flow-kit run <script>` 执行 CLI 包内置的受管运行时脚本。安装后的目标仓库不再复制 `.agents/scripts/`，用 `flow-kit run --list` 查看可用脚本。

```bash
# 列出可用脚本
flow-kit run --list

# 执行脚本
flow-kit run pipeline-run.mjs status --run <run-id>
flow-kit run confirm-doc.mjs <doc> --delegated "<用户原话>"
flow-kit run confirm-doc.mjs <doc> --delegated "<用户原话>" --memory m-xxxxxxxxxxxx
flow-kit run verify.mjs --scope
flow-kit run kb-search.mjs "GDPR"
flow-kit run kb-search.mjs --scope memory "中介层"
flow-kit run kb-search.mjs --eval tmp/kb-eval.json --k 5 --json
flow-kit run gen-workflow-index.mjs --check

# Hook 诊断
flow-kit hook --list
flow-kit hook --help
```

`kb-search.mjs` 默认按 BM25 排序（CJK 二元组、零依赖）；`--eval <file> --k N` 对同一批查询分别按 legacy（命中数/√KB）与 BM25 取前 k 比对，没有可判查询时显式输出 `insufficient-data`。`confirm-doc --memory m-…` 把记忆引用写入确认台账，`outcome-metrics` 据此输出注入命中率与采纳率。

`flow-kit docs module-map` 查阅模块地图与 30 分钟上手路径；仓库侧 `npm run module-map:check` 校验 `docs/MODULE_MAP.md` 托管块与真实 import 图零漂移（`node tools/module-map.mjs --write` 重建）。

Hook 诊断还支持 `check`、`status`、`test` 子命令，用于检查接线、查看状态和注入测试 payload。

### 11.5 演进与评测

| 命令 | 作用 |
|---|---|
| `flow-kit timeline` | 时序复盘 |
| `flow-kit shadow-run` | 影子试跑 |
| `flow-kit eval` | 行为评测 |
| `flow-kit evolve` | 周常离线演进审计：经验派生、dream、评测/结果指标、技能候选，出报告与提案 |
| `flow-kit runtime` | 混合运行时：`run\|status\|trace\|list`；宏循环/上下文/验证/预算/续跑；`--guard` 验证走 Guard Gateway 且 `--guard-max-calls` 限每 run 配额；多命令与 `--verify-plan` 影响面选测/全量回退；代码符号/导入索引、diff 与符号片段进上下文；用量/失败回流 usage 与 session-log；`trace --run <id>` 汇总单步 Guard 轨迹归因并与 `hud` 看板联动；`list --stats` 汇总完成率与成本；单步模型由外部 CLI 执行 |
| `flow-kit optimize-skill` | 技能自优化 |
| `flow-kit skills` | 技能 lint、eval、审计（安装用 `flow-kit add-skill`） |
| `flow-kit wiki` | 知识库检索与一致性 |
| `flow-kit workspace` | 多仓聚合（`init` / `status` / `dag`） |
| `flow-kit devcontainer` | 开发容器检查与构建 |

### 11.6 退出码与 JSON 输出契约

| 退出码 | 含义 |
|---|---|
| 0 | 成功（含告警性 advisory 输出） |
| 1 | 冲突 / 严格模式漂移 / 门禁失败 |
| 2 | 用法错误（未知命令、未知宿主、缺参） |
| 3 | 目标目录或 manifest 缺失 |
| 4 | 未知宿主 |
| 5 | IO 失败 |
| 6 | 安装锁冲突 |

`--json` 契约：stdout 只输出最终单个 JSON 对象，人类进度与告警写 stderr；`--version --json` 输出 `{"version":…}`，`--help --json` 输出 `{"help":…}`。

---

*手册维护记录：本手册以 Agent 宿主为第一入口，CLI 作为确定性运行时与 CI 自动化接口；随引擎版本持续演进。*
