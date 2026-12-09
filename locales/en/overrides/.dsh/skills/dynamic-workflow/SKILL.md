---
name: dynamic-workflow
description: DeepSeek Harness dynamic workflow entry: compile Workflow IR into a meta/script JSON bundle for the DSH workflow tool, with portable DAG fallback.
---

# Dynamic Workflow · DeepSeek Harness

Load this skill when the user asks for a dynamic workflow, multi-agent orchestration, or a DSH workflow.

## Steps

1. Read `.agents/commands/dynamic.md` and `.agents/config/workflow.schema.json`.
2. If the input is not Workflow IR, create `.agents/pipelines/<topic>.json`.
3. Compile and validate:

```bash
flow-kit workflow compile .agents/pipelines/<topic>.json --host dsh --dry-run
```

4. After approval, generate the bundle:

```bash
flow-kit workflow compile .agents/pipelines/<topic>.json --host dsh --force
```

5. Read `.dsh/workflows/<name>.json` and pass its `meta` and `script` fields to the DSH `workflow` tool. Never use `eval()` or concatenate arbitrary script text.
6. On `WORKFLOW_CAPABILITY_MISMATCH`, use the portable engine:

```bash
flow-kit workflow dag run .agents/pipelines/<topic>.json --executor claude --isolate --self-heal
```

## Boundaries

- DSH currently has no native journal/resume or cross-child token budget; use the portable DAG when those are required.
- Do not run shell commands directly inside DSH workflow scripts. Deterministic command nodes must fall back to the portable engine.
- Native orchestration must not bypass approval, write scope, budget, secret, or runtime-defense controls.
