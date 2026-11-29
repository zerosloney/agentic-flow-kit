---
name: db-migration-guard
description: Database migration and schema safety guard — for table schema, column changes, index tuning, and data backfills (STOP line #3 / L3 structural surface); guides lock avoidance, Expand/Contract deploy-safe SQL, rollback scripts, and idempotent backfills for zero-downtime evolution.
---

# db-migration-guard — Database Migration and Schema Safety Guard

## Trigger and Role

- **Trigger**:
  - Changes modifying database schema (DDL): adding/dropping tables, adding/renaming/dropping columns, modifying column types/constraints, adding/dropping indexes or foreign keys.
  - Changes containing ORM migration files (e.g. Flyway, Liquibase, Prisma, Alembic, Entity Framework Migrations).
  - Production data backfills or bulk record scrubbing (batch DML).
  - Hits root `AGENTS.md` STOP line #3 (data migration, schema changes, breaking format changes).
  - Hits `new-task.md` §1 L3 structural surface (schema / migration SQL).
- **Do NOT Trigger**:
  - Read-only query tuning (SELECT optimization, EXPLAIN without index creation).
  - In-memory database initialization strictly isolated within tests (e.g. `:memory:` SQLite).

## 1. High-Risk DDL Operations & Safe Alternatives

| High-Risk Operation | Production Risk | Safe Alternative |
|---|---|---|
| **Adding NOT NULL column without default** | Exclusive table lock, backfill failure or connection stalls | ① Add column as `NULL` $\rightarrow$ ② Backfill values in batches $\rightarrow$ ③ Alter column constraint to `NOT NULL` with default |
| **In-place RENAME COLUMN / TABLE** | Live applications using old names fail instantly with 500 errors | Follow Expand/Contract: ① Add new column $\rightarrow$ ② Application dual-write $\rightarrow$ ③ Migrate read queries $\rightarrow$ ④ Retire old column |
| **CREATE INDEX directly on large tables** | Locks write traffic, exhaust connection pools | Use concurrent/online index creation: PostgreSQL `CREATE INDEX CONCURRENTLY`; MySQL/InnoDB `ALGORITHM=INPLACE, LOCK=NONE` |
| **Shrinking column type width (e.g. varchar 255 $\rightarrow$ 64)** | Truncates data or triggers full table rewrite with exclusive locks | Statistically verify maximum stored length in production; execute during off-peak windows or keep wider type |
| **In-place DROP COLUMN while app is live** | Running app instances querying `SELECT *` crash immediately | Remove column references from application code and deploy first; drop column via standalone DDL after verified stable |

## 2. Two-Phase Deployment & Forward/Backward Compatibility

Database evolution must never assume scheduled maintenance downtime. It must guarantee that **any combination of old/new code and old/new schema works without error**:

```
Deployment Steps:
[Step 1: Deploy Non-Breaking DDL] ──> [Step 2: Rolling App Update] ──> [Step 3: Cleanup DDL]
Add nullable column / concurrent index   Old & new instances co-exist       All apps on new code; clean legacy columns
```

1. **Old Code + New Schema Compatibility**: After applying Step 1 DDL, old app instances continue running queries normally (new columns must be nullable or have defaults).
2. **New Code + Old Schema Compatibility**: In rolling or canary stages, new code encountering pre-migration rows must have fallback default handling.

## 3. Production Data Backfill (DML) Standards

For data backfills, migrations, and fixes:
1. **Batching**: Never run unbounded `UPDATE ... WHERE ...` across large tables; paginate with primary key cursors (`WHERE id > :lastId ORDER BY id LIMIT 500`) and COMMIT per batch.
2. **Pacing / Throttle**: Sleep between iterations (e.g. `sleep 50ms~100ms`) to avoid saturating replication pipelines or exhausting DB connection pools.
3. **Idempotency**: Backfills must be safely repeatable (`WHERE status = 'OLD'`) and support resumption at the last successful cursor.

## 4. Five Pre-Migration Verification Checkpoints

1. **Lock Duration**: What lock level is acquired (ACCESS EXCLUSIVE vs SHARE)? Is a safe `lock_timeout` configured (e.g. 3-second abort to avoid lock queues)?
2. **Impact Volume**: What is table row count and disk footprint? Are large fields (TEXT/BLOB) involved?
3. **Rollback Symmetry**: Every Up/Migrate migration must pair with a verified Down/Rollback script. Irreversible migrations must trigger explicit confirmation gates.
4. **Replication Lag & WAL Impact**: Will bulk DML spike replication delay or fill disk log buffers?
5. **Execution Window**: Document off-peak maintenance window requirements in spec / plan risk assessments.

## 5. Stage Integration

- **Design Stage**: For L3 structural changes, document exact DDL, lock safety assessments, rollback SQL, and phased deployment steps in spec; trigger independent review and user confirmation gate.
- **Build Stage**: Run both Up and Down directions locally (Up $\rightarrow$ Down $\rightarrow$ Up) before shipping migration files.
- **Deploy Stage**: Explicitly order whether DDL executes before or after application image rollout.
