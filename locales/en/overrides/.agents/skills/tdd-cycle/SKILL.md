---
name: tdd-cycle
description: Test-driven development (TDD) and test non-weakening guard — guides the strict Red-Green-Refactor cycle (fail first, minimal green, safe refactor); coordinates with fix-task and pre-write-check to strictly forbid weakening or deleting existing assertions.
---

# tdd-cycle — Test-Driven Development and Non-Weakening Guard

## Trigger and Role

- **Trigger**:
  - Bug fixes, regression reproductions, and defect resolving (coordinated with `flow-kit run fix-task.mjs start`).
  - Developing new domain logic, utility modules, algorithms, or APIs: establishing assertions before touching implementation.
  - User explicitly asks for `TDD`, `test-first`, `red-green-refactor`, `failing test first`, or `do not weaken tests`.
- **Do NOT Trigger**:
  - Pure documentation, Markdown, or comment edits.
  - Configuration tweaks or code formatting changes devoid of logical assertions.
  - Pure UI styling or static CSS tweaks (prefer `verify-ui`).

## 1. Core Cycle: Red - Green - Refactor

```
[1. Red] ───────────────────────> [2. Green] ───────────────────────> [3. Refactor]
Do not touch business code;       Write minimal production code;       Clean up code and remove duplication;
Write failing assertions & run.   Turn tests green; no extra designs.  Keep green; preserve external behavior.
   │                                                                           ▲
   └────────────────────────── Continuous Iteration ───────────────────────────┘
```

### Step 1: Red (Reproduce and Guard First)

1. **Absolute Restriction**: **Strictly forbid altering production/business code** before tests are written and verified failing.
2. **Lock Existing Tests (Bug Fix Mode)**:
   - Run `flow-kit run fix-task.mjs start --id <issue-id>` to activate pre-write checks, guarding existing test suites from unauthorized edits.
3. **Write Targeted Test Case**:
   - Create a dedicated test file or append a new test case to the existing test suite.
   - Assertions must model expected behavior precisely (exact values, state transitions, or specific error types).
4. **Verify True Failure**:
   - Execute the test command (e.g. `node --test tests/foo.test.mjs --test-name-pattern="reproduce"`).
   - **Inspect Failure Reason**: Failure must stem from unmet assertions (e.g. `Expected 200, got 500`). **Never mistake syntax errors, missing imports, or runtime crashes for valid assertion failure**.

### Step 2: Green (Minimal Implementation to Pass)

1. **Minimal Change Principle (YAGNI)**:
   - Implement only the simplest production code necessary to turn the failing test green.
   - Forbid speculative abstraction, unrequested parameters, or speculative architectural design.
2. **Verify All Pass**:
   - Rerun the test case to ensure it turns green.
   - Run the scoped test suite (e.g. `flow-kit run verify.mjs --scope`) to confirm no existing tests are broken.

### Step 3: Refactor (Sanitize Under Green Safety Net)

1. **Refactoring Discipline**:
   - Keep external API contracts stable.
   - Eliminate code duplication (DRY), sharpen naming semantics, and establish clear module boundaries (Deep Module).
2. **Step-by-Step Validation**:
   - Rerun tests after each incremental refactoring. Revert or correct immediately if tests break, ensuring the codebase stays green at all times.

## 2. Test Non-Weakening Rules

Modifying existing tests risks masking regression defects. Strictly follow these rules:

| Weakening Anti-Pattern | Consequence | Correct Practice |
|---|---|---|
| **Commenting out or deleting assertions** | Masks regression bugs, tears holes in safety net | Fix production defect until existing assertion passes |
| **Loosening assertion precision** (e.g. replacing `assert.equal(x, 42)` with `assert.ok(x)`) | Destroys detection fidelity; allows corrupt states through | Keep strict equality; if business requirements truly change, update spec via review |
| **Swallowing errors** (e.g. `catch (e) { /* ignore */ }`) | Silences unexpected faults, causing silent prod incidents | Assert on specific expected error types only (e.g. `assert.throws(..., ExpectedError)`) |
| **Increasing timeouts to hide performance regressions** | Blinds CI to performance cliffs | Diagnose and resolve latency bottleneck; do not mask with inflated timeout limits |

## 3. Workflow Integration

- **Stage Connection**:
  - **Build Stage**: Break implementation tasks into: Subtask 1 (Write failing test) $\rightarrow$ Subtask 2 (Implement to pass) $\rightarrow$ Subtask 3 (Refactor).
  - **Test Stage**: Verify full test suites. Upon bug fix completion, execute `flow-kit run fix-task.mjs stop` to release the guard window.
- **Gate Tooling**:
  - `fix-task.mjs`: Manages active fix task lifecycle and protections.
  - `check-scope.mjs` / `pre-write-check`: Rejects out-of-bounds file tampering and unauthorized test modifications.
