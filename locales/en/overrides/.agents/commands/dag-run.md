---
description: "Multi-agent DAG orchestration, Worktree isolation, ticket distillation, self-healing flywheel, and CI bridge"
stage: multi-agent-dag
triggers: ["run DAG pipeline", "init multi-agent pipeline", "inspect tickets/healing/worktrees"]
approval_required: false
---

# DAG Run · Declarative Multi-Agent Pipeline

> **Principle Receipt**: Citing a short name from `.agents/config/principles.md` MUST state which concrete decision it changed; bare citations do not count.

## 1. Presets & Execution
```bash
flow-kit workflow dag presets
flow-kit workflow dag init --preset feature-delivery --with-contracts
flow-kit workflow dag run .agents/pipelines/dag-feature-delivery.json --isolate --self-heal
```
- Presets: `feature-delivery`, `parallel-refactor`, `security-audit`, `bugfix-self-heal`, `approved-delivery`, `smart-delivery`; live cockpit via `flow-kit workflow board` (`#view-dag`).

## 2. Worktree Sandbox & Three-Way Merge
- `--isolate` runs write nodes in detached Git worktrees and enforces path boundaries before merging (zero main-workspace pollution).
- Overlapping edits use atomic `git merge-file`; conflicts default to `fail-fast` without writing markers. Inspect via `flow-kit workflow worktree list|inspect|prune`.

## 3. Role Perspective Distillation
- Upstream tickets project per target role within token budgets. Inspect via `flow-kit workflow ticket list|inspect|distill --node <id>`.

## 4. Heterogeneous Review & Read-Only Dual Gates
- `enforceHeterogeneousReview` prevents same-family self-review; read-only roles are hard-blocked across `agent-gateway`, `pre-write-check`, and `pre-shell-check`.

## 5. Self-Healing & Prescription Flywheel
- `--self-heal` enforces depth, budget, and oscillation circuit breakers; `TRANSIENT_OR_ENVIRONMENT` never pollutes `.agents/notes/prescriptions.json`.
- Outcomes feed `.agents/notes/prescriptions.json` (`+0.1` / `-0.2`, 14-day decay) for `flow-kit optimize-skill --extract`. CLI: `flow-kit workflow heal diagnose|inspect|prescriptions --sync`.

## 6. CI Gate Bridge
- `flow-kit workflow dag ci-report --strict --markdown --out dag-summary.md`; `flow-kit gate --markdown` appends the DAG summary automatically when runs exist.
