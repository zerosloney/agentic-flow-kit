# workflow — AI-Driven Closed Loop

This directory holds workflow task records (all tiers — `solo`, `team`, and `enterprise` — install the same core workflow files):
- **Task flow**: provides `intents/`, `specs/`, `plans/`, and `incidents/` consistently — use a lightweight `plan` for everyday L0/L1 changes, and follow `intent` → `spec` → `plan` for L2/L3 behavior, contract, or schema changes; when requirements live in Jira / GitHub Issues / Linear, link the external issue inside the `intent` instead of duplicating prose.
- **Governance tier (`--tier solo|team|enterprise`)**: differentiates engineering governance only (local gates, CI blocking posture, and `enterprise` host hardening / proof chain); the lean tier trims governance ceremony without trimming workflow files.
- **Audit pack (`--pack audit`)**: optionally adds derived indexes (`INDEX.md`, `effective-policy.md`), sharded ledgers, and full traceability artifacts.

> Engine reference manuals ship inside the package; read them via `flow-kit docs` without polluting the project repository.

## Directory Structure

| Directory | Purpose | Naming |
|---|---|---|
| `intents/` | L2/L3 entry: context, goals/non-goals, acceptance criteria, touched red lines (may link external issues) | `YYYY-MM-DD-<topic>.md` |
| `specs/` | L2/L3 design spec: behavior, data flow, system changes, constraint mapping, criteria | Same name as entry |
| `plans/` | L1 entry / L2/L3 implementation plan: change plan, task breakdown, verification & acceptance | `YYYY-MM-DD-<topic>.md` |
| `incidents/` | Incident retrospective: timeline, root cause, prevention verification, follow-up items | `YYYY-MM-DD-<topic>.md` |
| `evolution/` | Weekly offline evolution reports and proposals (generated; not part of the state machine; produced by `flow-kit evolve`) | `<date>.md` / `<date>-proposals.md` |

<!-- flow-kit:if pack=evolution -->
Use English `kebab-case` filenames (e.g., `2026-12-01-user-profile-cache.md`). Exploration-state artifact `decision-maps/` is also available when the `audit` pack is enabled (see `.agents/skills/wayfinder/SKILL.md`).
<!-- flow-kit:endif -->

## Document Protocol

All four document types start with a restricted YAML frontmatter (`key: value` per line):
- `状态`: `draft | approved | done | superseded | cancelled` for `intent` / `spec` / `plan`; `open | fixed | closed` for `incident` (put extra notes under `备注:`).
- `级别`: `L1 | L2 | L3`.
- `日期` / `发现`: `YYYY-MM-DD` (falls back to filename prefix when omitted).
- `模块`: vocabulary entry from `.agents/config/workflow-modules.txt`.
- L3 `spec` also records `确认结果` and `确认时间`.

**Core Rules**:
1. **Flag ambiguities explicitly**: insert `[NEEDS CLARIFICATION]: <one-line question>` in place instead of guessing; clear all markers before advancing to `approved`.
2. **Confirm before coding**: transition status only via `flow-kit run confirm-doc.mjs` (never hand-edit frontmatter status); after `approved`, modifying the commitment surface (goals / red lines / change plan / criteria) requires re-approval via `confirm-doc <doc> --reconfirm --delegated "<quote>"`.
3. **Keep templates read-only**: copy `_TEMPLATE.md` when drafting; do not edit the template files in place.

## Common Commands

- **New task**: follow `.agents/commands/new-task.md`, or run `flow-kit workflow new --topic <kebab-case> [--level L1|L2|L3] [--lite]`.
- **Status & check**: `flow-kit workflow status` and `flow-kit workflow check [--strict]`.
- **Live board**: `flow-kit workflow board [--port 8933]`.
- **Search & archive**: `flow-kit run kb-search.mjs "<term>"` and `flow-kit workflow archive [--execute]`.
- **Engine docs**: `flow-kit docs [configs|mechanisms|pipeline|steering]`.

## Execution Model & Routing

- **L0 minimal path**: small deterministic edits go straight to code, verify, and single commit with `L0: <criterion>`.
- **L1 fast track**: start with one `plan`, implement, verify, and close (ordinary L1 requirements: the approved state is kept in the confirmation ledger, so no intermediate commit is needed; code + plan(done) + confirmation shard + verify evidence can land in one commit).
- **L2 / L3 staged flow**: `intent` → `spec` (with independent review) → `plan` → implement & verify → close (see `.agents/commands/stages.md`).
<!-- flow-kit:if pack=audit -->
- When recording delegations in `workflow/delegations.md`, format assignees as `<subagent/role>@<model family>` (existing rows are not backfilled).
<!-- flow-kit:endif -->
- Independent review has no self-check fallback; subagents never bypass user confirmation gates or commit/deploy autonomously.
