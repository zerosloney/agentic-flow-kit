# 工作流契约盘点矩阵

> 盘点日期：2026-12-06  
> 范围：手动阶段流（`new-task` / `stages` / `workflow-closeout`）与 `pipeline-run` 文档状态机。  
> 不在范围：`src/workflow/dag-engine.mjs` 的节点状态机、宿主原生工作流编译器、治理探针内部状态。  
> 方法：同一规则分别核对文档声明、脚本实现、门禁实现、测试覆盖；以当前 `main` 工作树为准。

## 1. 结论摘要

当前工作流主干基本闭合并经过大量回归测试。P0、P1、P2 均已处理：

1. **fixed 状态语义已统一**：`fixed` 明确为 incident 的活跃中间态，只有 `closed` 才是终态；状态视图、归档技能和测试已对齐。
2. **活跃 Plan 定位已改为枚举驱动**：`scope` / `test-impact` / `handoff` 只接受 `doc.status.active` 中的状态，不再使用枚举外状态，也不再回退到终态 Plan。
3. **incident fixed 历史门已落地**：`fixed → closed` 前必须留下 fixed 提交；pipeline 在两跳之间自动补留痕提交。
4. **关单前检查已进入关单序列**：`workflow-closeout` 明确先执行 `workflow check` 与显式 Plan 的 `scope --strict`。
5. **L1 批量确认文案已统一**：首屏改为“逐跳迁移确认”，L1 多份首次确认使用 `--batch`。
6. **pipeline-run 阶段术语已统一**：改为“四阶段逻辑视图 + 内部状态机”，不再使用“六阶段闭环”。
7. **workflow README 已改为 L1 台账凭据关单**：approved 由确认台账留痕，代码 + plan(done) + 凭证可同一笔。

本轮契约盘点发现的问题已全部处理。

## 2. 图例

- **一致**：文档、实现、门禁和测试口径相同。
- **矛盾**：两份以上权威来源对同一规则给出不同答案。
- **缺口**：文档有承诺，但实现或门禁未覆盖。
- **歧义**：表述可被多种理解，容易导致执行分叉。
- **单源漂移**：已有枚举 / 注册表 / 配置单源，但消费方另抄了一份。

## 3. 契约矩阵

> 本表为 **2026-12-06 盘点存档**（结论与证据指当轮）。L1 关单语义的**现行权威矩阵**见 §3A——由契约表 `templates/engine/.agents/config/l1-gate-contracts.json` 渲染，CI（`npm run gate-contracts:check`）零漂移核对，本表 L1 关单行（C05–C10）不再手工维护。

| ID | 契约 | 文档声明 | 脚本实现 | 门禁 / 测试 | 结论 |
|---|---|---|---|---|---|
| C01 | 风险级别 | `new-task.md` §1：L0/L1/L2/L3，两问定级 | `pipeline-run.mjs` `LEVELS`、triage 路由 | `check-loop` 红线判低、pipeline triage 测试 | 一致 |
| C02 | L1 入口 | `new-task.md` §L1：一份 plan 即入口，不另立 intent | `fill-plan.mjs`、`stage-gates.mjs` L1 plan 豁免 | `confirm-doc` / `fill-plan` 测试 | 一致 |
| C03 | L2/L3 入口 | `stages.md`：intent → spec → plan | `stage-gates.mjs` `entryConfirmed` / `specConfirmed` | `confirm-doc` L2/L3 intent/spec/plan 测试 | 一致 |
| C04 | incident 生命周期 | `maintain.md`、`workflow-closeout`：open → fixed → closed | `confirm-doc.mjs` `nextStage` 两跳 | `confirm-doc-tasks-path.test.mjs` 多组两跳测试 | 一致 |
| C05 | 状态唯一写入口 | 命令 / 技能：只能 `confirm-doc` 改状态 | `applyTransition` 写 frontmatter | `ledgerStateGate` 防手改回退 | 一致 |
| C06 | L1 批量确认 | `new-task.md` 首屏“逐跳迁移确认”，L1 多份首次确认用 `--batch` | `confirm-doc.mjs` 仅 low 泳道可 `--batch` | `confirm-doc-tasks-path.test.mjs` 批量正反例、`skills.test.mjs` 文案契约 | 已处理（F4） |
| C07 | L1 关单提交 | `new-task.md` 第 6 步：approved 凭据认台账，代码 + plan(done) + 凭证可同笔 | `doneGateFor` 台账优先、历史兜底；`closeout.mjs` 只收文档候选 | `closeout.test.mjs`、`done-gate-ledger.test.mjs`、提交门测试、README 中英文契约 | 已处理（R10-1） |
| C08 | docs → done 凭据门 | `workflow-closeout`：approved 认确认台账行，存量件回退 git 历史 | `doneGateFor`：`ledgerApprovalHit` 指纹绑定 → `approvedTraceHit` 兜底 | `done-gate-ledger.test.mjs`、`confirm-doc` done 门测试 | 已处理（R10-1） |
| C09 | incident → closed 历史门 | `workflow-closeout`：fixed 须先在 git 历史 | `fixedGateFor` 检查 fixed 历史；pipeline 两跳间自动提交 | 新增 fixed 缺失/存在/legacy/tasks incident 与 pipeline 集成用例 | 已处理（F3） |
| C10 | 验收证据 | `workflow-closeout` §2：验收逐条勾选且带证据 | `acceptanceEvidenceGate` | `confirm-doc` 验收门测试 | 一致 |
| C11 | L2/L3 独立复核 | `stages.md` Design/Test 强制 independent reviewer | `reviewLineFor` + pipeline `code-review` 阶段 | 复核行、代码复核范围绑定测试 | 一致 |
| C12 | verify 失败路由 | `pipeline-run.md`：默认 verify → fix，预算 3 | `pipeline.json onFail` + `failRoute` | `pipeline-executor.test.mjs` 路由 / 耗尽测试 | 一致 |
| C13 | 归档终态 | `workflow` 技能：done/closed/superseded/cancelled 可归档；fixed 为活跃中间态 | `archive-sweep.mjs` terminal 不含 fixed，active 含 fixed | `archive-sweep.test.mjs` 新增 fixed 不归档用例 | 已处理（F1） |
| C14 | 活跃 incident | `workflow-enums.txt`：incident.active = open fixed | `status` / INDEX 按枚举，fixed 保持活跃 | `cli-workflow.test.mjs` 断言 open 与 fixed 均 active | 已处理（F1） |
| C15 | 活跃 Plan 定位 | `workflow` 技能：仅 draft / approved，状态取自 workflow-enums | `findActivePlan` 读取目标项目枚举，缺失时回退 kit 单源；无活跃 Plan 返回 null | 新增终态/非法 Plan 拒绝与 draft Plan 定位用例 | 已处理（F2） |
| C16 | pipeline 阶段数量 | `pipeline-run.md` / 脚本头注：四阶段逻辑视图 + 内部状态机 | `pipeline.json` 登记 31 个 stage；`stageBar` 显示 4 个逻辑阶段 | `skills.test.mjs` 中英文术语契约 | 已处理（F6） |
| C17 | 关单前 workflow check | `workflow-closeout` §0.1：关单前先跑 `workflow check` | 明确写入关单执行序列；`closeout.mjs` 保持薄串接，不重复实现 CLI | `closeout.test.mjs` 中英文文案契约 | 已处理（F5） |
| C18 | 关单前 scope 检查 | `workflow-closeout` §0.1：显式 Plan 路径运行 `scope --strict` | 明确写入关单执行序列；避免自动定位到已归档 Plan | `closeout.test.mjs` 中英文文案契约 | 已处理（F5） |

## 3A. L1 关单语义契约（现行权威矩阵，机器渲染）

<!-- gate-contracts:begin -->
> 机器渲染区：由 `tools/gate-contracts-check.mjs` 从 `templates/engine/.agents/config/l1-gate-contracts.json` 渲染；改契约表后运行 `node tools/gate-contracts-check.mjs --write-matrix` 再生本节，手改即 CI 红（`npm run gate-contracts:check` 零漂移核对）。

### hard 条款

| 条款 | 主张 | 机器判据 | 文档锚 | 负例测试 |
| --- | --- | --- | --- | --- |
| L1-CLOSE-01 | approved 凭据以确认台账行为准（指纹绑定），L1 关单无需 approved 中间提交；存量件无台账行时回退 git 历史 | `stage-gates.doneGateFor` | `.agents/commands/new-task.md`（zh+en）、`.agents/skills/workflow-closeout/SKILL.md`（zh+en） | `tests/done-gate-ledger.test.mjs` `L1-CLOSE-01` |
| L1-CLOSE-02 | 同一句有实义的用户原话跨 L1 文档禁复用（整句相等或互相包含都算）；多份须首次确认即 --batch 一次代录 | `quote-grounding.findReusedDelegatedQuote` | `.agents/commands/new-task.md`（zh+en）、`.agents/skills/workflow-closeout/SKILL.md` | `tests/confirm-doc-tasks-path.test.mjs` `L1-CLOSE-02` |
| L1-CLOSE-03 | 关单前验收逐条勾选且每项带「证据：」；未勾项、缺证据标注在 confirm-doc 处被拒 | `stage-gates.acceptanceEvidenceGate（policy 锚 verifyHardSince）` | `.agents/skills/workflow-closeout/SKILL.md`（zh+en） | `tests/confirm-doc-tasks-path.test.mjs` `L1-CLOSE-03` |
| L1-CLOSE-04 | 关单改动面对账：自 approved 锚起逐提交对账到工作区，改了未声明的文件即拒 | `stage-gates.scopeGate（policy 锚 scopeSince）` | `.agents/skills/workflow-closeout/SKILL.md`（zh+en） | `tests/scope-gate.test.mjs` `L1-CLOSE-04` |
| L1-CLOSE-05 | 先确认后改代码：产品路径提交须出现在 approved plan 正文（L0 极简道豁免另行受限） | `check-confirm-order.decide` | `.agents/commands/new-task.md`（zh+en） | `tests/check-confirm-order.test.mjs` `L1-CLOSE-05` |
| L1-CLOSE-06 | incident fixed→closed 前须 fixed 态先入 git 历史（与 plan 的 approved 门不同：不适用台账优先；存量件豁免同款） | `stage-gates.fixedGateFor` | `.agents/skills/workflow-closeout/SKILL.md`（zh+en） | `tests/confirm-doc-tasks-path.test.mjs` `L1-CLOSE-06` |
| L1-CLOSE-07 | incident →fixed/→closed 前须「复盘三件套」三节齐 + 是否需要新 intent 行；缺项在 confirm-doc 处被拒 | `stage-gates.incidentTrioGate` | `.agents/skills/workflow-closeout/SKILL.md`（zh+en） | `tests/confirm-doc-tasks-path.test.mjs` `L1-CLOSE-07` |
| L1-CLOSE-09 | 状态行只由 confirm-doc 写：状态行与台账末行不一致（手改 / 回滚 / 超前）即 tamper，拒绝后续确认 | `stage-gates.ledgerStateGate` | `.agents/skills/workflow-closeout/SKILL.md`（zh+en） | `tests/done-gate-ledger.test.mjs` `L1-CLOSE-09` |

### humanOnly（暂不立硬条款，人工复核）

| 条款 | 主张 | 复核期 |
| --- | --- | --- |
| L1-HUM-01 | L1 同族同名配对仍为人工自核（配对硬门已降 WARN，不重硬） | 2027-03 |
| L1-HUM-02 | 月份键按 UTC 取与日历日口径不一致（BACKLOG #60），整套换时区待裁决 | 2027-01 |
| L1-HUM-03 | kit 仓常驻文档无预算门（BACKLOG #55 内核；rule-budgets 机制可推广到仓自身） | 2027-03 |

> 存量豁免登记：81 条 messageExemptions（分组原因见契约表；新语义应立条款而非扩豁免）。
<!-- gate-contracts:end -->

## 4. 问题清单

### F1 · 高（已处理）：`fixed` 同时被当成中间态、活跃态和终态

**处理前证据**

- `templates/engine/.agents/scripts/confirm-doc.mjs:110-116`：incident 必须 `open → fixed → closed`，`fixed` 不是终态。
- `templates/engine/.agents/scripts/archive-sweep.mjs:27-28`：`TERMINAL` 不含 `fixed`，`ACTIVE` 包含 `fixed`。
- `templates/engine/.agents/config/workflow-enums.txt:17-18`：`incident.status.active=open`，不含 `fixed`。
- `templates/engine/.agents/scripts/gen-workflow-index.mjs:8-10,234-237`：注释承认 fixed 是“待收口”，但渲染时按 `ACTIVE_STATUS` 过滤，fixed 被折叠进档案计数。
- `templates/engine/.agents/skills/workflow/SKILL.md:69`：把 `fixed` 列为可归档终态。
- `tests/cli-workflow.test.mjs:356-373`：断言 fixed 不在 active，且注释称其“must be archived”。

**影响**

用户会看到 incident 从活跃列表消失，被计入“档案”，但文件仍在 `workflow/incidents/`，且 `archive-sweep` 不会物理归档。处于 fixed、尚未 closed 的事故可能失去可见性。

**建议**

以状态机为准，明确：

- `open`：待修复，活跃。
- `fixed`：修复已落地、待关单验证，活跃。
- `closed`：终态。

已按此方案处理：同步修改 `workflow-enums.txt`、工作流技能文档、INDEX/status 测试，fixed 在活跃层显示为“待关单”。

### F2 · 高（已处理）：`findActivePlan` 可能选中 draft 或 done Plan

**处理前证据**

- `src/commands/workflow/shared.mjs:143-183`：先硬编码 `implementing / in_progress / approved / review`，找不到后返回最新任意 Plan。
- `templates/engine/.agents/config/workflow-enums.txt:12-16`：合法 docs 状态只有 `draft / approved / done / superseded / cancelled`，active 只有 `draft / approved`。
- `templates/engine/.agents/skills/workflow/SKILL.md:115`：文档重复了同一套枚举外优先级。
- `tests/cli-workflow.test.mjs:841-879`：自动定位测试使用 `status: implementing`，与真实 workflow frontmatter 的 `状态: approved` 协议不同。

**影响**

`workflow scope`、`workflow test-impact`、`workflow handoff` 在未显式指定 Plan 时，可能拿终态 Plan 做范围校验，或拿 draft Plan 生成交接卡片，导致误判。

**建议**

- 从 `workflow-enums.mjs` 读取 `doc.status.active`。
- 只允许 `draft / approved` 参与自动定位；`done / superseded / cancelled` 直接排除。
- 没有活跃 Plan 时返回 `null`，不要回退到最新任意文件。
- 测试改用真实 frontmatter 键 `状态:`，并补“只有 done Plan”“只有 draft Plan”“非法状态”三类用例。

已按此方案处理，并增加终态 / 非法状态 Plan 不被自动定位的回归测试。

### F3 · 中高（已处理）：关单技能承诺 fixed 历史门，但实现没有

**处理前证据**

- `templates/engine/.agents/skills/workflow-closeout/SKILL.md:15`：incident 的 `fixed` 必须先进入当前分支 git 历史。
- 英文覆盖同文同义。
- `templates/engine/.agents/scripts/stage-gates.mjs:694-712`：`doneGateFor` 明确只服务 docs，incident 的 fixed/closed 不在门内。
- `confirm-doc.mjs:501-503` 只在 `target === 'done'` 时调用 `doneGateFor`。
- 全仓搜索未发现 `fixedTraceHit` 或对应 fixed 历史测试。

**影响**

文档要求与机器行为不一致：Agent 可能多做一次提交，也可能跳过文档要求而门禁不报。

**建议**

二选一并落测试：

1. 若契约要求 fixed 先留痕：新增 `fixedGateFor` / `fixedTraceHit`，在 `fixed → closed` 前执法。
2. 若允许 fixed 与 closed 同批：修改关单技能，不再承诺 fixed 历史门。

已按方案 1 实现：`statusTraceHit` 统一 approved / fixed 判据，`fixedGateFor` 复用同款豁免；pipeline 在 open→fixed 与 fixed→closed 之间补 fixed 留痕提交。

### F4 · 中（已处理）：L1 首屏“逐份确认”与 `--batch` 冲突

**处理前证据**

- `templates/engine/.agents/commands/new-task.md:3`：首屏写“逐份确认”。
- 同文件 `:67`：明确 L1 多份文档应首次确认就用 `--batch`。
- `stage-gates.mjs:35-37`：`BATCH_HINT` 已是提示单源。
- `confirm-doc-tasks-path.test.mjs` 已覆盖批量正反例。

**影响**

Agent 可能按首屏逐份确认，随后第二份被跨文档引文复用门拒绝。仓库历史盲评已多次出现该类摩擦。

**建议**

已将首屏改为“逐跳迁移确认（L1 多份首次确认用 `--batch`）”，中英文同步，并新增文案契约测试。

### F5 · 中（已处理）：关单前检查只写在技能协同节，未接入关单入口

**处理前证据**

- `templates/engine/.agents/skills/workflow/SKILL.md:184-192`：关单前要求 `workflow check`，关单前要求 `workflow scope --strict`。
- `templates/engine/.agents/skills/workflow-closeout/SKILL.md:21-84`：执行序列从自核、verify、勾验收、代录、索引到提交，不含前两项。
- `templates/engine/.agents/scripts/closeout.mjs:131-166`：只串接 confirm-doc、index、git add、commit。

**影响**

Agent 从 `workflow-closeout` 入口出发时，可能完全看不到协同节中的前置检查。

**建议**

已在 `workflow-closeout` §0.1 显式写入两项前置检查，并要求显式传入同名 Plan 路径；暂不扩大 `closeout.mjs` 职责，避免重复实现 CLI 与归档 Plan 自动定位冲突。

### F6 · 中低（已处理）：pipeline “六阶段”与实际 stage 数不一致

**处理前证据**

- `templates/engine/.agents/commands/pipeline-run.md:2`：描述“六阶段闭环”。
- `templates/engine/.agents/scripts/pipeline-run.mjs:3`：同款表述。
- `templates/engine/.agents/config/pipeline.json:3-35`：登记 31 个 stage。
- `pipeline-run.mjs:1289-1304`：`stageBar` 只显示 Plan / Design / Build / Test 四个逻辑阶段。

**影响**

用户无法判断“六阶段”究竟指逻辑阶段、显示阶段还是内部状态机。

**建议**

统一定义：

已统一为“四阶段逻辑视图 + 内部状态机”：逻辑阶段为 Plan / Design / Build / Test，内部状态以 `pipeline.json.stages` 为准；引擎命令、脚本头注、8 个宿主指针、英文覆盖与生成器均已同步。

### F7 · 低（已处理）：README 的提交形态概括未体现 L1 例外

**处理前证据**

- `templates/scaffold/workflow/README.md:48`：概括为“确认后的 workflow 文档一笔，代码另笔”。
- `templates/engine/.agents/commands/new-task.md:69`：L1 第一笔是 approved plan + 代码，第二笔才是 done + 凭证。

**影响**

README 的概括可能让 L1 使用者拆错提交，进而触发 approved 凭据门或先确认后改代码门。

**建议**

已在 workflow README 中英文追溯节明确 L1 台账凭据关单形态，并新增文档契约测试。

## 5. 修复优先级

### P0（已处理）：先修可见性和错误定位

1. **F1 fixed 语义统一**：避免 incident 从活跃视图消失却未归档。
2. **F2 活跃 Plan 定位**：避免 scope / handoff / test-impact 使用错误 Plan。

### P1（已处理）：补齐文档与门禁契约

3. **F3 fixed 历史门**：明确承诺并落机器检查，或删除承诺。
4. **F5 关单前检查入序列**：让 closeout 入口自包含。
5. **F4 L1 batch 文案**：减少确认门摩擦。

### P2（已处理）：术语和概括清理

6. **F6 pipeline 阶段术语**。
7. **F7 README 提交形态**。

## 6. 验证记录

- P0 针对性测试：`node --test tests/cli-workflow.test.mjs tests/confirm-doc-tasks-path.test.mjs tests/archive-sweep.test.mjs tests/pipeline-executor.test.mjs tests/closeout.test.mjs`
- P0 结果：**227 项通过，0 失败，0 跳过**。
- P1 针对性测试：`node --test tests/confirm-doc-tasks-path.test.mjs tests/closeout.test.mjs tests/pipeline-executor.test.mjs tests/skills.test.mjs tests/cli-workflow.test.mjs`
- P1 结果：**256 项通过，0 失败，0 跳过**。
- P2 针对性测试：`node --test tests/skills.test.mjs tests/pipeline-executor.test.mjs tests/cli-workflow.test.mjs`
- P2 结果：**197 项通过，0 失败，0 跳过**。
- `npm run lint:templates`：5 个检查面全部通过。
- `npm run check:i18n`：148 个英文覆盖文件均为最新。
- `npm run policy:check`：策略面一致，53 行机制登记。
- `git diff --check`：通过。
- P0 处理后探针确认：
  - `incident.status.active = ["open", "fixed"]`
  - `archive-sweep.TERMINAL` 不含 `fixed`
  - `archive-sweep.ACTIVE` 含 `fixed`
  - 只有 `done` / `superseded` / `cancelled` / 非法状态 Plan 时，`findActivePlan` 返回 `null`
  - `draft` 与 `approved` Plan 可被自动定位
- P1 新增验证：
  - fixed 未提交历史时 `fixed → closed` 被拒，提交后放行
  - legacy fixed incident 保持豁免
  - pipeline tasks incident 同样受 fixed 历史门约束
  - pipeline 在两跳之间自动提交 fixed 留痕
  - 关单技能中英文均包含 `workflow check` 与 `scope --strict`
  - new-task 首屏中英文均不再使用“逐份确认 / confirm each item”
- P2 新增验证：
  - pipeline-run 引擎命令、脚本头注、宿主指针与英文覆盖均不再使用“六阶段闭环 / six-stage loop”
  - workflow README 中英文均明确 L1 台账凭据关单形态
- 未运行完整 `npm test`。

## 7. 后续维护建议

- 将本矩阵作为工作流契约的回归清单；规则变化时同步更新“文档 / 实现 / 门禁 / 测试”四列。
- 状态枚举、活跃态、终态、归档资格必须由同一份枚举或配置派生，禁止消费方自定义。
- 文档中的“必须 / 前置 / 关单前”承诺，要么有机器检查，要么明确标注为人工纪律。
- 新增工作流规则时，先决定它属于哪一层：文档流程、状态机、门禁、还是观测视图；四层不能各自定义。

## 8. P0 处理记录（2026-12-06）

### F1：fixed 活跃语义

- `workflow-enums.txt`：`incident.status.active=open fixed`。
- 工作流技能中英文文档：归档终态移除 `fixed`，明确 fixed 是待关单验证的活跃中间态。
- `cli-workflow.test.mjs`：fixed 与 open 都必须在 active 列表。
- `archive-sweep.test.mjs`：新增 fixed 不进入归档候选的回归用例。

### F2：活跃 Plan 枚举驱动

- `findActivePlan` 改为异步读取 `workflow-enums.mjs`：优先读取目标项目 `.agents/config/workflow-enums.txt`，裸仓库回退 kit 单源。
- 只保留 `doc.status.active` 中的 Plan；没有活跃 Plan 时返回 `null`，不再回退最新任意文件。
- `scope` / `test-impact` / `handoff` 调用点同步 `await`。
- 中英文技能文档删除 `implementing / in_progress / review` 旧优先级。
- 测试夹具改用真实 `状态:` frontmatter，并覆盖终态/非法 Plan 与 draft-only 场景。

## 9. P1 处理记录（2026-12-06）

### F3：incident fixed 历史门

- `stage-gates.mjs`：新增 `statusTraceHit` / `fixedTraceHit` / `fixedGateFor`，与 `historyGateFor` 共用判据和豁免（R10-1 起 plan 的 approved 门另走台账优先，incident 的 fixed 门不变）。
- `confirm-doc.mjs`：`fixed → closed` 前调用 `fixedGateFor`，手动 incident 与 pipeline tasks incident 同口径。
- `pipeline-run.mjs`：open→fixed 后自动提交 fixed 留痕，再等待 closed 确认。
- 测试覆盖 fixed 历史缺失、存在、legacy 豁免、tasks incident 与 pipeline 集成路径。

### F4：L1 批量确认文案

- `new-task.md` 首屏改为“逐跳迁移确认（L1 多份首次确认用 `--batch`）”。
- 英文覆盖同步改为“confirm each transition”，不再使用“confirm each item”。
- `skills.test.mjs` 新增中英文文案契约测试。

### F5：关单前检查入序列

- `workflow-closeout` §0.1 新增显式前置检查：`workflow check` 与 `workflow scope <同名 plan 路径> --strict`。
- 要求显式传入活跃或归档 Plan 路径，不依赖自动定位。
- `closeout.mjs` 保持薄串接；避免把 CLI 编排与归档 Plan 定位重复实现进运行时脚本。
- `closeout.test.mjs` 新增中英文前置检查文案契约测试。

## 10. P2 处理记录（2026-12-06）

### F6：pipeline-run 阶段术语

- 引擎命令与脚本头注改为“四阶段逻辑视图 + 内部状态机”。
- 8 个宿主指针同步更新，英文覆盖与 `make-en-host-overrides.mjs` 生成映射同步。
- `new-task` 的六阶段生命周期索引保持不变，避免混淆两种层级。
- `skills.test.mjs` 新增中英文术语契约测试。

### F7：workflow README 的 L1 提交形态

- 中文 README 追溯节明确：approved 由确认台账留痕，代码 + plan(done) + 确认分片 + verify 凭证可同一笔。
- 英文覆盖同步说明 no intermediate commit is needed。
- `skills.test.mjs` 新增中英文 README 契约测试。
