---
name: diagnose-and-heal
description: Timeline trace diagnosis and self-healing prescription flywheel — guides systematic troubleshooting when gates or retries stall; leverages timeline-trace event logs and keyframes to locate root cause, query prescriptions, and record fixes to avoid blind trial-and-error loops.
---

# diagnose-and-heal — Timeline Trace Diagnosis and Self-Healing Flywheel

## Trigger and Role

- **Trigger**:
  - Static gates (`verify.mjs`, `check-loop`, `commit-check`) consistently fail, and 1~2 direct edits fail to resolve the issue.
  - Encountering retry loops, state oscillation (`loop_oscillation`), or circuit breaker triggers (`CIRCUIT_BREAKER_HALTED`).
  - Need to inspect historical execution trajectory via Timeline Trace to debug subtle timing or lifecycle failures.
  - After resolving a tricky, recurring issue, extracting structured knowledge prescriptions for automated self-healing in future tasks.
- **Do NOT Trigger**:
  - Obvious localized syntax or typo errors (fix directly via compiler/linter diagnostics).
  - Normal feature planning without debugging or diagnostic needs.

## 1. Four-Step Diagnosis and Healing Process

```
[1. Timeline Trace] ──────────> [2. Attribution] ──────────> [3. Prescription Match] ───> [4. Heal & Store]
Inspect timeline events;        Classify failure dimension;   Query verified prescriptions;     Root-cause fix and record;
Pinpoint initial divergence.    Isolate physical root cause.  Verify conditions before applying. Stop repetitive retry loops.
```

### Step 1: Timeline Trace

1. **Extract Run Trajectory**:
   - Locate the execution run ID (`runId`) and inspect the timeline event stream:
     ```bash
     node .agents/scripts/timeline-trace.mjs inspect --run-id <run-id>
     ```
   - For an interactive offline overview, export the trace snapshot:
     ```bash
     node .agents/scripts/timeline-trace.mjs export --run-id <run-id>
     ```
2. **Analyze State Keyframes**:
   - Filter keyframe transitions: `STAGE_ENTER` $\rightarrow$ `STEP_EXECUTED` $\rightarrow$ `GATE_EVALUATED` $\rightarrow$ `STATUS_ROLLBACK`.
   - **Identify Divergence**: Pinpoint the **first event** where status turned `failed` or triggered a `rollback`.

### Step 2: Failure Attribution

Map failure symptoms to standardized attribution dimensions (aligned with `failure-attribution.mjs`):

| Category | Typical Symptom | Investigation Angle |
|---|---|---|
| **`touch-set`** | Unauthorized file modification outside plan | Verify declared files in plan; check if upstream dependencies were touched |
<!-- flow-kit:if tier=standard,enterprise -->
| **`semantic-sandbox`** | Boundary violation, private symbol leak | Inspect module export boundaries and layering rules (see `codebase-design`) |
<!-- flow-kit:endif -->
| **`arch`** | Circular dependency, layer bypass | Run `flow-kit arch check` to inspect dependency graph |
| **`test-failure`** | Assertion or integration failure | Use `tdd-cycle` to isolate differences between assertions and implementation |
| **`policy-drift`** | Derivative artifact drift, anchor tamper | Check if files outside generated anchor markers were manually edited |
| **`budget-exceeded`** | Resident surface size exceeds budget | Check byte growth; enforce one-in-one-out or calibrated budget expansion |

### Step 3: Prescription Matching

1. **Query Prescription Store**:
   - Search for historical prescriptions matching the failure pattern:
     ```bash
     node .agents/scripts/self-healing-prescriptions.mjs query --category <category>
     ```
2. **Evaluate Prescription Validity**:
   - Inspect `confidence` and `hitCount`.
   - **Prudent Application**: Verify whether the current problem context genuinely satisfies the prescription's prerequisites. If decayed or marked obsolete, adjust manually rather than applying blindly.

### Step 4: Root-Cause Healing and Prescription Storage

1. **Heal Root Cause**:
   - Fix at the deepest point of origin; never patch symptoms at intermediate call sites.
   - Run minimal verification suites to verify that the timeline trace turns green.
2. **Record Self-Healing Knowledge**:
   - If the issue represents a recurring pattern, record a structured prescription:
     ```bash
     node .agents/scripts/self-healing-prescriptions.mjs record \
       --category <category> \
       --pattern "<failure-pattern>" \
       --fix "<actionable-fix-steps>" \
       --files "path/to/target1,path/to/target2"
     ```
   - Ensure the remedy steps are precise and actionable.

## 2. Self-Healing Budget & Environmental Noise Filtering

- **DAG Self-Healing CLI**: When a multi-agent DAG node fails, run `flow-kit workflow heal diagnose --node <id>` for failure classification and plan preview, `flow-kit workflow heal inspect` for healing history, and `flow-kit workflow heal prescriptions --sync` to sync verified recoveries into `.agents/notes/prescriptions.json`.
- **Depth, Budget & Oscillation Circuit Breakers**: Exceeding per-node depth, exhausting global pipeline budget, or repeating identical failure signature hashes must trip the circuit breaker and escalate immediately.
- **Environmental Noise Filtering**: `TRANSIENT_OR_ENVIRONMENT` failures (network blips, transient lock timeouts, missing runtime env) must never be written to `.agents/notes/prescriptions.json`.

## 3. Anti-Patterns to Avoid

- **Blind Retry Slamming**: Modifying code repeatedly without understanding the root cause in hopes of lucky test passes.
- **Symptom Masking**: Silencing gates, commenting out checks, or relaxing rules simply to force a green status.
- **Unrecorded Trials**: Solving complex traps without recording prescriptions, condemning future agents to repeat the exact same debugging ordeal.
