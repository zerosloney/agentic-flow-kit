---
description: Dynamic workflow entry: compile requirements into a native host workflow, with portable DAG fallback
stage: entry
triggers:
  - "wf-dynamic"
  - "dynamic workflow"
approval_required: true
---

# Dynamic Workflow Entry

> Choose this or `pipeline-run`, never both. flow-kit still owns deterministic state, confirmation gates and evidence; the native workflow only orchestrates subagents.

## 1. Input

- If the argument is a `.json` file, use it as Workflow IR.
- Otherwise create `.agents/pipelines/<topic>.json` that conforms to `.agents/config/workflow.schema.json`.

## 2. Compile and check capabilities

```bash
flow-kit workflow compile .agents/pipelines/<topic>.json --host claude --dry-run
```

- On success, show the script path, node count, concurrency and features, then wait for approval.
- On `WORKFLOW_CAPABILITY_MISMATCH`, do not weaken the IR. Use the portable engine:

```bash
flow-kit workflow dag run .agents/pipelines/<topic>.json --dry-run
flow-kit workflow dag run .agents/pipelines/<topic>.json --executor claude --isolate --self-heal
```

## 3. Run

- After approval, launch the generated script through the current host's native workflow entry.
- Claude Code starts dynamic workflows from `.claude/workflows/<name>.js`.
- Observe only; do not mutate host state by hand. Use native stop/resume controls.
- Persist artifacts, node results and the run summary in the canonical journal, including the native run id.

## 4. Forbidden

- Never execute arbitrary model-generated JavaScript; only run scripts compiled from IR.
- Never bypass approval, write scope, budget, secret or runtime-defense controls.
- Never run a native workflow and the portable DAG for the same task at the same time.
