---
description: "Controlled headless driver and isolated shadow sandbox run, providing a triple physical safeguard: step budget, timeout circuit breaker, and state fingerprint anti-stall loop detection"
stage: verify
triggers:
  - "shadow-run"
  - "shadow run"
  - "headless run"
  - "controlled run"
approval_required: false
next: .agents/commands/pipeline-run.md
---

# shadow-run · Controlled Headless Driver and Shadow Trial Run

Driven by the `headless-driver.mjs` module, this command provides a physically isolated shadow sandbox workspace for high-risk refactoring, complex long-horizon autonomous exploration, and preliminary plan verification, protected by a triple physical safeguard network.

---

## 1. Core Operating Commands

### 1.1 Start an Isolated Shadow Trial Run
```bash
# Execute a headless trial run of a target task in an isolated shadow sandbox
flow-kit run headless-driver.mjs run \
  --task "<task-description>" \
  --max-steps 30 \
  --timeout 180000 \
  [--sync-on-success]
```

Parameters:
- `--max-steps <N>`: Hard step budget ceiling (default 50 steps), triggers circuit break and suspension when exceeded;
- `--timeout <ms>`: Wall-clock timeout ceiling in milliseconds (default 300000ms), triggers hard interception;
- `--sync-on-success`: Sync code changes back to the production workspace only when the trial succeeds and all gates pass; by default changes are not synced and only an evaluation report is generated.

### 1.2 Clean and Reset Shadow Workspace
```bash
# Explicitly reset the shadow sandbox temporary directory
flow-kit run headless-driver.mjs clean
```

---

## 2. Triple Physical Safeguard Mechanisms

1. **Step Budget Circuit Breaker**:
   The execution engine accurately tracks work order transitions and tool calls, immediately halting with `STOP_MAX_STEPS` once the step limit is reached to prevent unbounded wandering.
2. **Wall-Clock Timeout Circuit Breaker**:
   An engine-level timer watchdog terminates child processes and releases resources if execution exceeds the configured duration, halting with `STOP_TIMEOUT`.
3. **State Fingerprint Loop Detection (Anti-Stall)**:
   Each iteration computes a combined hash fingerprint of work order goals and workspace file mutations. If repetitive identical states are detected without convergence, the engine classifies it as an infinite loop and halts with `STOP_STALL_LOOP` to prevent wasted token consumption.

---

## 3. Safety and Compliance Rules

1. **Zero Production Pollution**: All exploratory code modifications and test builds run exclusively inside the shadow sandbox directory and are discarded on failure without polluting the Git workspace;
2. **Gate Prerequisites**: Artifacts from shadow runs must unconditionally pass the full `verify.mjs` test suite before syncing to trunk;
3. **Audit Trail**: All events during the trial run are automatically registered with `timeline-trace.mjs` to ensure forensic traceability.
