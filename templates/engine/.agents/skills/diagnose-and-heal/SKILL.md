---
name: diagnose-and-heal
description: 时序排障追溯与处方自愈沉淀 — 指导当门禁失败或多轮修改受阻时的系统性排障；配合 timeline-trace 时序事件流与关键帧提取定位根因，结合 self-healing-prescriptions 检索与沉淀结构化知识处方，终结死循环盲目试错。
---

# diagnose-and-heal — 时序排障追溯与处方自愈沉淀

## 触发与定位

- **触发场景**：
  - 静态门禁（`verify.mjs`、`check-loop`、`commit-check`）持续报警，且 1~2 次原地修改未生效。
  - 执行过程中遭遇死循环试错、状态反复震荡（`loop_oscillation`）、超时熔断（`CIRCUIT_BREAKER_HALTED`）。
  - 需要回溯流水线历史时序轨迹（Timeline Trace）定位非显式时序性缺陷。
  - 成功定位并根治高频易错问题，需要沉淀结构化处方（Prescription）供后续自愈。
- **非触发场景**：
  - 显而易见的单点语法或拼写错误（直接根据编译器或 Linter 提示修正即可）。
  - 全新特性正常设计规划阶段（无排障与自愈诉求）。

## 1. 四步排障与自愈流程

```
[1. 时序回溯 (Trace)] ───────> [2. 根因归因 (Attribution)] ───> [3. 处方匹配 (Rx Match)] ───> [4. 根治与沉淀 (Heal & Store)]
提取 timeline 关键帧；        对齐失败分类与触碰边界；         检索高置信度自愈处方；           治根不治表，回写知识处方，
定位首次偏离预期时刻。        明确物理根因与直接诱因。         验证适用前提，防盲目套用。       终结后续类似任务死循环。
```

### 第一步：时序回溯（Timeline Trace）

1. **提取运行态轨迹**：
   - 查看流水线运行 ID（runId），读取对应时序事件流：
     ```bash
     node .agents/scripts/timeline-trace.mjs inspect --run-id <run-id>
     ```
   - 若需全景审查，可导出交互式回溯快照：
     ```bash
     node .agents/scripts/timeline-trace.mjs export --run-id <run-id>
     ```
2. **分析关键跃迁帧**：
   - 过滤关键帧事件：`STAGE_ENTER` $\rightarrow$ `STEP_EXECUTED` $\rightarrow$ `GATE_EVALUATED` $\rightarrow$ `STATUS_ROLLBACK`。
   - **锁定断裂点**：找出**第一次**状态判定为 `failed` 或触发 `rollback` 的具体时间点与执行动作。

### 第二步：根因归因（Failure Attribution）

将症状映射为根因分类（参考 `failure-attribution.mjs` 标准维度）：

| 归因分类 | 典型表现 | 排障切入点 |
|---|---|---|
| **`touch-set`** | 触碰未授权文件、超出计划范围 | 检查 plan 声明的修改文件列表，是否误伤了上游公共依赖 |
<!-- flow-kit:if tier=standard,enterprise -->
| **`semantic-sandbox`** | 跨模块调用违规、私有变量穿透 | 检查模块导出边界与分层约束（参考 `codebase-design`） |
<!-- flow-kit:endif -->
| **`arch`** | 循环依赖、越层调用、分层规则被破 | 运行 `flow-kit arch check` 检查架构分层图 |
| **`test-failure`** | 单元测试或集成断言红灯 | 配合 `tdd-cycle` 检查断言逻辑与生产逻辑差异 |
| **`policy-drift`** | 派生工件漂移、锚点覆盖被拒 | 检查是否在生成工件锚点外进行非法手改 |
| **`budget-exceeded`** | 常驻面大小超限（`rule-budget` 红灯） | 检查各文件字节增长，执行一进一出或合规扩容 |

### 第三步：处方匹配（Prescription Search）

1. **查询既有处方库**：
   - 检索是否有历史沉淀的同类处方：
     ```bash
     node .agents/scripts/self-healing-prescriptions.mjs query --category <category>
     ```
2. **评估处方置信度与适用性**：
   - 查看匹配处方的 `confidence`（置信度）与 `hitCount`（成功命中次数）。
   - **审慎应用**：核对当前上下文是否完全满足处方的前置条件。若处方处于退火（decay）状态或已被标记为部分失效，切勿盲目套用，须根据现场情况修正。

### 第四步：根治实施与处方沉淀（Heal & Store）

1. **根治原则**：
   - 治根不治表：在调用链最深层的根本原因处修复，严禁在调用点打补丁。
   - 重新执行最小验证集，验证时序轨迹转绿。
2. **沉淀自愈知识处方**：
   - 若该问题具有模式代表性，生成结构化知识处方供后续 Agent 自愈复用：
     ```bash
     node .agents/scripts/self-healing-prescriptions.mjs record \
       --category <category> \
       --pattern "<failure-pattern>" \
       --fix "<actionable-fix-steps>" \
       --files "path/to/target1,path/to/target2"
     ```
   - 确保处方步骤具备清晰可执行性，杜绝含糊其辞的泛化描述。

## 2. 自愈预算与环境噪声过滤

- **DAG 自愈命令**：多智能体 DAG 节点失败时，使用 `flow-kit workflow heal diagnose --node <id>` 查看故障分类与推荐方案，`flow-kit workflow heal inspect` 回溯自愈记录，`flow-kit workflow heal prescriptions --sync` 将历史成功记录同步至 `.agents/notes/prescriptions.json`。
- **深度、预算与振荡熔断**：同一节点超最大自愈深度、整条流水线耗尽自愈预算、或连续尝试产生相同错误签名哈希时，必须立刻触发安全熔断升级人工，禁止死循环试错。
- **环境噪声过滤**：`TRANSIENT_OR_ENVIRONMENT`（网络抖动、锁超时、临时环境缺失）严禁写入 `.agents/notes/prescriptions.json`，避免污染跨运行代码经验处方库。

## 3. 避免排障反模式

- **盲目重试（Retry Slamming）**：在没有定位到根因前，连续多次微调代码并寄希望于测试碰巧通过（不仅浪费 Token，更易触发死循环熔断）。
- **掩盖症状（Symptom Masking）**：为了让门禁通过而直接关掉门禁、注释规则或跳过检查项。
- **无痕试错（Unrecorded Trial）**：经过多轮复杂排查解决难题后，不沉淀任何处方或经验，导致后续任务在同类问题上再次踩坑。
