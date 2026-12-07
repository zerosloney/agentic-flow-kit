# 发布运行健康门禁 Runbook

> 适用范围：已使用 `flow-kit delivery` 部署台账与运行观察的项目。
> 定位：opt-in 消费端，不改变默认 CI、合入或发布流程；不执行远端部署、不自动回滚。

## 1. 前置条件

1. 已生成交付证明并登记部署记录：

   ```bash
   flow-kit delivery attest --evidence evidence --artifact artifact.tgz --out proof.json
   flow-kit delivery record --proof proof.json --artifact artifact.tgz --env production --status succeeded --deployment-id dep-prod-1 --approval <approver>
   ```

2. 监控、APM 或巡检任务能够输出 JSON 指标文件。
3. 发布流水线能读取部署记录 ID，并能执行 `flow-kit delivery check`。

## 2. 指标文件

`flow-kit delivery observe --record <record-id> --input <metrics.json>` 接受闭集 `flow-kit-delivery-metrics-input/v1`：

```json
{
  "version": 1,
  "metrics": {
    "errorRate": 0.2,
    "p95LatencyMs": 120,
    "availability": 99.99
  },
  "incidents": ["2026-12-06-api-latency"],
  "observedAt": "2026-12-06T00:05:00.000Z",
  "windowStart": "2026-12-06T00:00:00.000Z",
  "windowEnd": "2026-12-06T00:05:00.000Z"
}
```

- 三个指标键必填，值可为 `null`；任一缺失时健康状态为 `insufficient-data`。
- CLI flags 按字段覆盖文件值，例如 `--error-rate 0.1` 覆盖文件中的 errorRate。
- `--incident` 必须命中 `workflow/incidents/` 中的真实文件。
- 失败观察可用 `--create-incident <slug> --incident-module <module>` 生成 open incident；后续 healthy 观察会幂等回填恢复时间线。
- 健康阈值来自 `.agents/config/delivery-health.json`（`version: 1`，`thresholds` 下 `errorRate` / `availability` / `p95LatencyMs` 各含 `degraded` / `failed` 两档；缺省 errorRate 1/5、availability 99/95、p95LatencyMs 1000/3000）。
- 引用 incident 时，即使指标全部健康，健康状态也会降为 `degraded`（默认 warn，可用 `--on-degraded fail` 阻断）。

## 3. 发布后门禁

```bash
flow-kit delivery check \
  --record <record-id> \
  --on-degraded warn \
  --on-insufficient-data fail \
  --max-age-seconds 300 \
  --json
```

| 健康状态 | production 默认 | 说明 |
|---|---|---|
| `healthy` | pass / 0 | 观察新鲜且指标达标 |
| `degraded` | warn / 0 | 默认告警；`--on-degraded fail` 可阻断 |
| `failed` | fail / 1 | 永远阻断，不允许降级 |
| `insufficient-data` | fail / 1 | 无观察或指标不完整；test/staging 默认 warn |
| `stale-observation`（reason，非健康状态） | fail / 1 | 启用 max-age 后，旧观察始终阻断 |

退出码：0 通过或告警，1 门禁失败或台账损坏，2 用法错误，3 记录不存在/歧义，5 IO 错误。

## 4. 平台接入示例

### GitHub Actions

```yaml
- name: Delivery health gate
  run: |
    npx --yes agentic-flow-kit delivery check \
      --record "$DEPLOYMENT_RECORD_ID" \
      --on-degraded warn \
      --on-insufficient-data fail \
      --max-age-seconds 300 \
      --json
```

### Azure Pipelines

```yaml
- script: |
    npx --yes agentic-flow-kit delivery check \
      --record "$(DEPLOYMENT_RECORD_ID)" \
      --on-degraded warn \
      --on-insufficient-data fail \
      --max-age-seconds 300 \
      --json
  displayName: Delivery health gate
```

### GitLab CI

```yaml
delivery-health:
  stage: verify
  script:
    - npx --yes agentic-flow-kit delivery check --record "$DEPLOYMENT_RECORD_ID" --on-degraded warn --on-insufficient-data fail --max-age-seconds 300 --json
```

以上示例均为 opt-in；平台审批、部署作业和远端环境仍由项目侧发布系统负责。

## 5. 失败处置

1. 保存 `delivery check --json` 输出作为证据。
2. `health-failed`：查看关联 incident 与 advisory 回滚建议；回滚必须人工审批。
3. `insufficient-data`：补齐观察或指标，不把缺失当作健康。
4. `stale-observation`：重新采集当前窗口指标。
5. 台账损坏或记录不存在：停止发布门禁，修复数据后重跑；不要手改观察 root。
