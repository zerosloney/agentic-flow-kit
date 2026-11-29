---
name: db-migration-guard
description: 数据库迁移与 Schema 变更安全防线——面向表结构、字段变更、索引调整与数据订正（STOP 线 #3 / L3 数据结构面）；指导智能体规避长事务锁表、设计双阶段发布兼容 SQL、编写可逆回滚脚本并保障数据订正幂等；供「涉及 DB 改动是否安全 / 迁移如何零停机」类问题使用。
---

# db-migration-guard — 数据库迁移与 Schema 变更安全防线

## 触发与定位

- **触发**：
  - 改动涉及数据库表结构变更（DDL）：新增/删除表、新增/重命名/删除字段、修改列类型或约束、增删索引或外键。
  - 改动包含 ORM Migration 文件（如 Flyway、Liquibase、Prisma、Alembic、Entity Framework Migrations）。
  - 生产数据订正或存量数据洗牌（DML 批量刷数据）。
  - 命中根 `AGENTS.md` STOP 线 #3（数据迁移、Schema 变更、破坏性格式改动）。
  - 命中 `new-task.md` §1 L3 结构面（schema / 迁移 SQL）。
- **不触发**：
  - 纯业务只读查询优化（SELECT 语句改写、EXPLAIN 分析且不加索引）。
  - 测试用例私有的内存数据库（如 `:memory:` SQLite）初始化。

## 1. 高危 DDL 违禁项与安全替代方案

| 高危操作 | 生产隐患 | 安全替代方案 |
|---|---|---|
| **加 NOT NULL 列且无默认值** | 全表锁定、历史数据填充失败或阻塞在线读写 | ① 先加 `NULL` 列 $\rightarrow$ ② 后台分批回填默认值 $\rightarrow$ ③ 变更列约束为 `NOT NULL` |
| **直接 RENAME COLUMN / TABLE** | 旧版本应用正在运行，直接改名导致在线查询全线 500 | 遵循 Expand/Contract：① 加新列 $\rightarrow$ ② 应用层双写 $\rightarrow$ ③ 迁移读流量 $\rightarrow$ ④ 废弃旧列 |
| **大表直接 CREATE INDEX** | 锁整表写操作，引发数据库连接池爆满与雪崩 | 使用并发/无锁建索引机制：PostgreSQL 用 `CREATE INDEX CONCURRENTLY`；MySQL/InnoDB 用 `ALGORITHM=INPLACE, LOCK=NONE` |
| **缩小列类型长度（如 varchar 255 $\rightarrow$ 64）** | 截断存量数据，或触发表重写引发长时间排他锁 | 必须先在线统计实际最大数据长度，确无超长数据时再评估低峰期执行，否则保留大类型 |
| **在线直接 DROP COLUMN** | 旧应用代码若仍有 `SELECT *` 或写入映射，直接报错崩溃 | 先在代码层移除该列的所有读写引用并发布上线，观察平稳后，再单独执行 DDL 删除废弃列 |

## 2. 双阶段发布与向前/向后双向兼容

数据库变更绝不能假设「停机切库」，必须满足**新老版本代码与新老数据库 Schema 任意组合均能正常工作**：

```
部署步序：
[Step 1: 发布兼容 DDL] ────> [Step 2: 滚动更新应用] ────> [Step 3: 收敛清理 DDL]
加可空新列/新索引           新旧实例共存期间均能读写       全量切至新代码后，清理旧列/触发器
```

1. **老代码 + 新 Schema 必须兼容**：执行 Step 1 DDL 后，存量旧版应用实例仍能正常执行读写（老代码不认识新列，新列必须允许为 NULL 或有默认值）。
2. **新代码 + 旧 Schema 必须兼容**：新代码在灰度或滚动发布阶段，若读取到尚未迁移的数据行，必须有容错兜底逻辑。

## 3. 生产批量数据订正（DML）规范

对于历史数据修补、数据订正脚本：
1. **分批提交（Batching）**：严禁单条事务 `UPDATE ... WHERE ...` 涉及万级以上行；必须通过主键游标分页（如 `WHERE id > :lastId ORDER BY id LIMIT 500`）分批更新并逐批 COMMIT。
2. **限流防抖**：每批处理后主动休眠（如 `sleep 50ms~100ms`），避免打满主从复制延迟（Replication Lag）或抢占正常业务连接。
3. **幂等性与重放安全**：订正脚本多次执行结果必须保持一致（如 `WHERE status = 'OLD'`），失败时可在断点处重新执行。

## 4. 迁移前五项强制自验清单

1. **锁耗时预估**：该 DDL 执行需要持有什么级别的锁（ACCESS EXCLUSIVE 还是 SHARE）？是否配置了安全的 `lock_timeout`（如 3 秒超时放弃，避免死锁排队）？
2. **影响数据量**：目标表目前行数与体积多大？是否有大字段（TEXT/BLOB）？
3. **回滚脚本对等性**：每一份 Up / Migrate 脚本必须附带经过真实测试的 Down / Rollback 脚本。无法回滚的变更（如直接 DROP 列）必须触发确认门重点批注。
4. **主从延迟与 WAL 影响**：大批量 DML 是否会导致日志暴增或副本延迟？
5. **执行时机**：明确标记是否需要低峰期执行，记录在 spec / plan 的风险评估节。

## 5. 阶段联动与落地

- **Design 阶段**：L3 结构面涉及数据迁移时，在 spec「系统改动清单 / 数据流」中写明完整的 DDL 语句、锁安全评估、回滚 SQL 及双阶段发布方案；触发独立复核与用户确认门。
- **Build 阶段**：编写迁移脚本时，本地必须对 Rollback 脚本执行正反向测试（Up $\rightarrow$ Down $\rightarrow$ Up）；涉及数据订正脚本时必须在测试库验证批次与幂等。
- **Deploy 阶段**：在上线清单中明确先跑 DDL 还是先部署代码。
