# `flow-kit delivery check` 规格与测试矩阵

> 状态：Accepted，owner 已确认门禁语义
> 日期：2026-12-06
> 范围：只定义命令契约、门禁语义与测试矩阵；本文件不代表实现已开始。
> 前置能力：`delivery record|promote|rollback`、`delivery observe|status`、`flow-kit-delivery-observation/v1`。

## 1. 目标与非目标

### 目标

- 为 CI/CD、发布流水线和人工发布提供只读的部署运行健康门禁。
- 消费指定部署记录的最新观察，输出稳定 JSON 与明确退出码。
- `failed` 必须阻断；`degraded` 与 `insufficient-data` 是否阻断由显式策略决定。
- 保持零运行时依赖、无远端调用、无写盘副作用。

### 非目标

- 不采集指标、不创建观察、不修改 incident、不执行回滚。
- 不重新部署、不访问 CI/CD 或 APM 远端。
- 不改变 `delivery status` 的现有输出与退出码。
- 不在 v1 实现多记录聚合、时间序列查询或自动修复。

## 2. CLI 契约

```text
flow-kit delivery check --record <record-id> [--on-degraded warn|fail] [--on-insufficient-data warn|fail] [--max-age-seconds <n>] [--json]
```

| 参数 | 形状 | 默认 | 说明 |
|---|---|---|---|
| `--record` | value，必填 | 无 | 完整 64 位 record id 或唯一前缀；歧义前缀拒绝 |
| `--on-degraded` | enum | `warn` | `degraded` 的决策：warning 或 fail |
| `--on-insufficient-data` | enum | 按环境：`production=fail`，`test/staging=warn` | `insufficient-data` 的决策；显式值覆盖环境默认 |
| `--max-age-seconds` | positive integer | 不限制 | 最新观察超过该年龄时 fail，原因 `stale-observation` |
| `--json` | boolean | false | stdout 只输出单个 JSON 对象；文本模式遵循现有 CLI 约定 |

约束：

- `failed` 永远 fail，不允许降级。
- `healthy` 在未触发 `stale-observation` 时永远 pass。
- 策略参数使用显式枚举，避免多个布尔开关产生冲突组合。
- `--max-age-seconds` 必须是正整数；缺值、0、负数、非数字均为用法错误。
- `--record` 只在 `delivery` 顶层命令下取值；其他命令的 `--record` 既有布尔语义不变。

## 3. 门禁语义

### 3.1 观察选择

1. 按 `--record` 定位唯一部署记录。
2. 读取该记录的全部观察，按 `observedAt` 升序排序，取最后一条作为最新观察。
3. 无观察时 `health = insufficient-data`。
4. 有观察时直接使用观察内已校验的 `health`；`check` 不重新计算阈值。
5. 若启用 `--max-age-seconds` 且最新观察年龄超过阈值，决策附加原因 `stale-observation`。

### 3.2 决策矩阵

| 最新健康状态 | 默认决策 | 显式覆盖 |
|---|---|---|
| `healthy` | pass / 0 | 不可覆盖 |
| `degraded` | warn / 0 | `--on-degraded fail` → fail / 1 |
| `failed` | fail / 1 | 不可覆盖 |
| `insufficient-data` | production：fail / 1；test/staging：warn / 0 | `--on-insufficient-data warn\|fail` 覆盖环境默认 |

补充规则：

- `stale-observation` 独立于健康状态，始终 fail / 1。
- `degraded` 的 warning 必须出现在文本输出或 JSON `reasons` 中，不能静默通过。
- `insufficient-data` 的 warning 同样必须显式可见。
- incident ID 只作为上下文输出；健康状态已由 `observe` 决定，`check` 不二次判定。

### 3.3 回滚建议

- 当最新健康状态为 `failed` 且存在同环境、同证明、同制品的上一成功记录时，JSON 可携带 `rollbackRecommendation`。
- 建议必须保持 `advisory: true`。
- `check` 只展示建议，不调用 `delivery rollback`，不写部署台账。

## 4. 输出契约

### 4.1 JSON

拟新增闭集 schema `flow-kit-delivery-check/v1`：

```json
{
  "schema": "flow-kit-delivery-check/v1",
  "ok": true,
  "decision": "pass",
  "health": "healthy",
  "record": {
    "id": "<64-hex>",
    "deploymentId": "dep-prod-1",
    "environment": "production",
    "deliveryRoot": "<64-hex>",
    "artifactSha256": "<64-hex>"
  },
  "observation": {
    "count": 1,
    "latestId": "<64-hex>",
    "observedAt": "2026-12-06T00:04:00.000Z",
    "incidents": []
  },
  "policy": {
    "onDegraded": "warn",
    "onInsufficientData": "fail",
    "maxAgeSeconds": null
  },
  "rollbackRecommendation": null,
  "reasons": [],
  "problems": []
}
```

字段纪律：

- `ok` 表示门禁是否通过；warning 视为 `ok: true`、`decision: "warn"`、退出码 0。
- `decision` 闭集为 `pass | warn | fail`。
- `health` 闭集为 `healthy | degraded | failed | insufficient-data`；无法评估时为 `null`。
- `record` 在记录不存在、歧义或台账损坏时为 `null`。
- `policy.onInsufficientData` 在记录尚未定位、环境未知时为 `null`；正常评估时必为 `warn | fail`。
- `reasons` 使用稳定机器码，至少包括 `health-degraded`、`health-failed`、`insufficient-data`、`stale-observation`；JSON 输出只包含当前决策涉及的原因。
- `problems` 用于记录无法评估的错误，如台账损坏、记录不存在。
- 无观察时 `observation: null`。
- JSON 模式即使决策为 fail，也仍输出完整单对象到 stdout。

### 4.2 文本

- pass：输出一行摘要，包含 record id、health。
- warn：输出 warning 摘要与原因。
- fail：输出失败摘要与原因；文本模式写 stderr。
- 中英文文案经 `locales/<lang>/installer.json`，不直接硬编码。

## 5. 退出码

| 退出码 | 场景 |
|---|---|
| 0 | pass 或 warn |
| 1 | 门禁 fail，或部署/观察台账损坏、观察完整性校验失败 |
| 2 | 用法错误：缺少 `--record`、非法策略值、非法 `--max-age-seconds` |
| 3 | 部署记录不存在或 ID 不唯一（拟新增 `DELIVERY_RECORD_NOT_FOUND`） |
| 5 | 无法读取文件等 IO 错误 |

说明：

- `check` 是只读命令，不获取写锁；即使存在 `observations.lock` 或 `deployments.lock` 也不影响读取。
- 预期内运行时错误应在 `--json` 下输出 `ok:false`、`decision:"fail"`、`problems`，而不是抛裸异常。
- 用法错误沿用全局 CLI 约定：stderr 报错、退出码 2。

## 6. 测试矩阵

### 6.1 纯函数测试

| ID | 场景 | 期望 |
|---|---|---|
| DC-U01 | 多条观察按 `observedAt` 排序 | 取时间最新一条，不依赖 JSONL 追加顺序 |
| DC-U02 | 无观察 | `health=insufficient-data`，`observation=null` |
| DC-U03 | production 无显式策略 | `onInsufficientData=fail` |
| DC-U04 | test/staging 无显式策略 | `onInsufficientData=warn` |
| DC-U05 | 显式 `--on-insufficient-data` | 覆盖环境默认 |
| DC-U06 | `degraded` 默认与显式 fail | 分别得到 warn / fail |
| DC-U07 | `failed` 遇到任何策略 | 始终 fail |
| DC-U08 | `healthy` 遇到任何策略 | 始终 pass |
| DC-U09 | 年龄正好等于 `maxAgeSeconds` | 不判 stale |
| DC-U10 | 年龄大于 `maxAgeSeconds` | 附加 `stale-observation` 且 fail |
| DC-U11 | 无观察且启用 max-age | 只报 `insufficient-data`，不报 stale |
| DC-U12 | 原因生成 | 只输出当前决策相关原因，使用稳定机器码 |

### 6.2 CLI 集成测试

| ID | 场景 | 命令/夹具 | 期望 decision / exit | 关键断言 |
|---|---|---|---|---|
| DC-C01 | 缺少 record | `delivery check --json` | usage / 2 | stderr 有用法错误；不写盘 |
| DC-C02 | 非法 degraded 策略 | `--on-degraded maybe` | usage / 2 | 指出合法值 `warn|fail` |
| DC-C03 | 非法 insufficient 策略 | `--on-insufficient-data maybe` | usage / 2 | 指出合法值 `warn|fail` |
| DC-C04 | 非法 max-age | `0`、`-1`、`abc`、缺值 | usage / 2 | 必须是正整数 |
| DC-C05 | 完整 record id | healthy 观察 | pass / 0 | JSON `ok:true`、`decision:pass` |
| DC-C06 | 唯一前缀 | healthy 观察 | pass / 0 | 与完整 ID 结果一致 |
| DC-C07 | 歧义前缀 | 两条记录共享前缀 | fail / 3 | `problems` 指明不唯一 |
| DC-C08 | 记录不存在 | 随机 64 hex | fail / 3 | `problems` 指明不存在 |
| DC-C09 | production 无观察 | 默认策略 | fail / 1 | `health=insufficient-data` |
| DC-C10 | staging 无观察 | 默认策略 | warn / 0 | `decision=warn`，原因可见 |
| DC-C11 | test 无观察 | 默认策略 | warn / 0 | `decision=warn`，原因可见 |
| DC-C12 | healthy | 任意环境 | pass / 0 | 无 warning/fail 原因 |
| DC-C13 | degraded 默认 | 任意环境 | warn / 0 | `reasons` 含 `health-degraded` |
| DC-C14 | degraded 显式 fail | `--on-degraded fail` | fail / 1 | `reasons` 含 `health-degraded` |
| DC-C15 | failed 默认 | 任意环境 | fail / 1 | `reasons` 含 `health-failed` |
| DC-C16 | failed 不允许降级 | `--on-insufficient-data warn` | fail / 1 | 仍为 `health-failed` |
| DC-C17 | production insufficient 显式 warn | `--on-insufficient-data warn` | warn / 0 | 覆盖环境默认 |
| DC-C18 | staging insufficient 显式 fail | `--on-insufficient-data fail` | fail / 1 | 覆盖环境默认 |
| DC-C19 | healthy 但观察过旧 | `--max-age-seconds 60` | fail / 1 | `reasons` 含 `stale-observation` |
| DC-C20 | 观察年龄恰好阈值 | 固定时钟 | pass / 0 | 不报 stale |
| DC-C21 | 追加顺序与时间顺序相反 | 两条观察 | 正确 | 选 `observedAt` 最新 |
| DC-C22 | healthy 后出现 insufficient | 两条观察 | 按环境策略 | 最新状态生效 |
| DC-C23 | failed 后出现 healthy | 两条观察 | pass / 0 | 恢复后放行 |
| DC-C24 | incident 关联 | 观察带 incident ID | 不变 | JSON 原样带出去重后的 ID |
| DC-C25 | failed 且有回滚候选 | 同证明同制品上一成功记录 | fail / 1 | recommendation 为 advisory；台账哈希不变 |
| DC-C26 | failed 且无回滚候选 | 无上一成功记录 | fail / 1 | `rollbackRecommendation:null` |
| DC-C27 | 部署台账损坏 | 非法 JSONL | fail / 1 | JSON `problems` 含损坏原因 |
| DC-C28 | 观察台账损坏 | 非法 JSONL | fail / 1 | JSON `problems` 含损坏原因 |
| DC-C29 | 观察被篡改 | 修改字段但不重算 root | fail / 1 | fail-closed |
| DC-C30 | 写锁存在 | 新建两个 lock 文件 | 正常读取 | 不获取、不删除、不修改锁 |
| DC-C31 | 只读性 | 命令前后快照 | 不变 | 文件集合、内容哈希、mtime 均不变 |
| DC-C32 | JSON schema | 真实输出 | 通过 | 闭集、必填、类型、枚举、格式全部校验 |
| DC-C33 | 文本国际化 | zh-CN / en | 通过 | 摘要、warning、fail 均本地化 |
| DC-C34 | warning 可见性 | degraded / insufficient warn | warn / 0 | 文本或 JSON 均显式出现原因 |
| DC-C35 | 既有命令兼容 | `delivery status/observe` | 不变 | 输出与退出码保持原样 |
| DC-C36 | 参数解析兼容 | 非 delivery 命令的 `--record` | 不变 | 仍按既有布尔旗标处理 |
| DC-C37 | max-age 且无观察 | production | fail / 1 | 只报 insufficient，不报 stale |
| DC-C38 | JSON 失败输出 | 门禁 fail | fail / 1 | stdout 仍为单个完整 JSON 对象 |

### 6.3 非功能检查

- **零副作用**：不创建 lock、不写观察/部署台账、不修改 incident、不调用远端。
- **fail-closed**：记录不存在、ID 歧义、台账损坏、观察完整性失败均不得放行。
- **兼容性**：旧 manifest、无 `.agents/delivery/` 的项目、既有 `status/observe` 行为不受影响。
- **可观测性**：warning 与 fail 都有稳定原因码，CI 可直接消费 `decision` 与 `reasons`。
- **性能**：只读取目标项目的部署与观察台账，不遍历全仓，不启动子进程。

## 7. 验收清单

实现获批后，至少满足：

1. `schemas/delivery-check.schema.json` 为闭集 schema，真实输出通过校验。
2. DC-U01–DC-U12、DC-C01–DC-C38 全部有自动化测试。
3. 中英文帮助、文本输出和错误文案齐全，`check:i18n` 通过。
4. `delivery status/observe` 现有测试保持全绿。
5. `npm test`、`npm run lint:templates`、`npm run check:i18n`、`git diff --check` 通过。
6. 在 `tfs-cli` 隔离副本复演：healthy 放行、degraded 告警、failed 阻断、production 无观察阻断、stale 阻断。
7. 原 `tfs-cli` 工作区保持干净。

## 8. 已确认决策

| ID | 决策 | 建议 |
|---|---|---|
| D1 | 策略参数用显式枚举还是布尔开关 | 用 `--on-degraded warn\|fail`、`--on-insufficient-data warn\|fail`，避免开关冲突 |
| D2 | `insufficient-data` 默认策略 | production 默认 fail；test/staging 默认 warn |
| D3 | `degraded` 默认策略 | 默认 warn / exit 0，显式 `--on-degraded fail` 才阻断 |
| D4 | 是否加入新鲜度门 | 加入可选 `--max-age-seconds`，默认不限制；启用后 stale 始终 fail |
| D5 | 记录不存在/歧义的退出码 | 使用 3，与 target/manifest 缺失同类；门禁失败与数据错误使用 1 |
| D6 | 是否为输出新增 schema | 新增 `flow-kit-delivery-check/v1` 闭集 schema，保证 CI 消费稳定 |
| D7 | stale 是否可被策略降级 | 不可；stale 表示无法证明当前健康，始终 fail |

确认记录：owner 于 2026-12-06 选择 D1–D7 的推荐项；本 spec 作为实现与验收契约。

## 9. 实现回执

- 核心模块：`src/install/delivery-check.mjs`
- 输出 schema：`schemas/delivery-check.schema.json`
- CLI：`flow-kit delivery check`
- 专项测试：`tests/delivery-check.test.mjs`，覆盖 DC-U01–DC-U12 与 DC-C01–DC-C38
- 实现状态：已完成。
- 联合专项：`node --test tests/delivery-check.test.mjs tests/delivery-observe.test.mjs tests/delivery-record.test.mjs tests/delivery-attest.test.mjs tests/metrics.test.mjs`，77/77 通过。
- 隔离复演：production 无观察 fail/1、healthy pass/0、degraded warn/0、failed fail/1、stale fail/1；证据见 `docs/reference-delivery-baseline-tfs-cli-2026-12-06.md` §9。
- 全量回归：`npm test` 3176 项，3167 通过、0 失败、9 跳过；`lint:templates`、`check:i18n`、`git diff --check` 均通过。
- 发布接入：opt-in runbook 见 `docs/delivery-release-runbook.md`；Deploy 命令模板已补 observe/check、策略与退出码说明，英文覆盖仅链接 Runbook，不默认改变 CI 行为。
- 后续反馈增强：`observe --input`、incident 引用校验/自动生成/恢复回填已完成；#36 真实安装首跑回归测试已补。
