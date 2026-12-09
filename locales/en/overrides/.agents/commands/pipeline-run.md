---
description: pipeline-run automated driver entry — single command drives a four-stage logical view backed by an internal state machine (work-order protocol + machine gates + verbatim recording); mutually exclusive with manual stage routing, do not mix
stage: entry
triggers:
  - "pipeline-run"
  - "run the executor"
  - "run fully automated"
approval_required: true
fallback: the main agent personally fills the AI slot (work orders are completed by the main agent, with no dependency on subagents)
next: loop and advance to done according to the run's stop points
---

# pipeline-run · Fully Automated Closed-Loop Executor Entry

The stage machine is aligned with the commands manual. Mutually exclusive with manual stage routing; do not mix.

> **Battle-tested 2026-11-18**; cold-start self-healing: fresh installs without commits have engine-generated files under controlled exemption; clean zero-commit workspaces can run directly.

> **Division of labor**: deterministic parts are driven by the `pipeline-run.mjs` state machine (fill-* $\rightarrow$ confirm-doc $\rightarrow$ verify.mjs $\rightarrow$ git, all exit codes recorded); the AI slot executes per the work-order protocol; human gates stop on arrival and their words are recorded verbatim; the host must not change state on its own.
> **Artifact directory**: pipeline artifacts are collected into `workflow/tasks/<date>-<topic>/` (`intent.md`/`incident.md`/`spec.md`/`plan.md`/`code-review.md`), isolated from the manual path (`intents/`, `plans/`, `specs/`) — manual scanners do not scan `tasks/`; the two document families never interfere.

## 1. Protocol

**Input**: raw requirement text
**Process**:
1. **Start**: `flow-kit run pipeline-run.mjs start "<raw requirement text>"` (may pre-judge and add `--hint "kind=… level=… module=…"`)
2. **Loop reading stop points**: the last stdout line is the machine marker `PIPELINE-STOP <type> …` $\rightarrow$ branch by type:

| Stop type | Action | Re-run command |
|---|---|---|
| `work-order <runId> <work-order id>` | Read the full work order $\rightarrow$ **work by the order** (see the table below) | `next` (implement/fix requires `--files "a,b"`) |
| `await-confirm <runId> <doc>` | **Human gate**: relay key points and request confirmation $\rightarrow$ after the user gives the go-ahead | `next --delegated "<user's verbatim words>"` (verbatim words) |
| `gate-fail <runId> <stage>` | Read the problems reason $\rightarrow$ fix, then rerun the same path | `next` (no gate bypass / no `--no-verify`) |
| `done <runId>` | Report a summary (stage bar / gate count / commit chain) | Flow ends |
| `aborted <runId>` | Report the abort state and archive location | Flow ends |

> CI red and PR conflicts add no new stop type: they always go through the existing `gate-fail` / `await-confirm` stops; `tfs-pr checks` is a read-only locating aid only and takes no part in gates; automatic merge and automatic force push are forbidden.

### Work-Order Type Execution Matrix

| Work-order type | Execution requirement | Load on entry (coupled, see new-task §1c) |
|---|---|---|
| **triage** | Backfill `next --triage "kind=… level=… module=… topic=<English kebab>"`. A closed-set term requires that level. Too low stops. | Do not load a skill. |
| **draft** | Draft the specified document | Follow `new-task.md` §1c: intent→Plan, spec→Design, plan→Build. |
| **implement / fix** | Edit only paths listed in the plan change section. `--files` must match git status. Paths outside the plan stop at `await-confirm`. Do not self-approve. | Load the same `new-task.md` §1c row: implement→Build, fix→Maintain. |
| **review / closeout** | Produce per the order and write to the specified location (after review-only reporting, finish with `--done`) | Load the same `new-task.md` §1c row: review→Review, closeout→Test. |

<!-- flow-kit:if pack=evolution -->
> `draft` work order: `wayfinder` only for cross-session open surfaces.
<!-- flow-kit:endif -->

3. **Abort**: the user explicitly declines $\rightarrow$ `abort --run <id> --to superseded|cancelled --delegated "<verbatim words>"` (approved documents go through confirm-doc --to one by one)
4. **Observe** (optional): `status [--run <id>] [--json]` / `watch` (`dashboard`) TUI / `inspect [target]`

### Extended Reference (details in `.agents/notes/pipeline-run-reference.md`)

- **Debugging, Resume & Parallel Gates (R3-5)**: supports `next --step`, `gate <script.mjs>`, `next --gate <script.mjs>`, `next --retry <0-5>`, `next --parallel "a,b"`, `resume --run <id>`, and `stageArtifacts` enforcement in `.agents/config/pipeline.json`.
- **Failure Routing & Independent Code-Diff Review (R6-1 / R6-2)**: `onFail` (`verify → fix`, `retry: 3`) with Smart Fix 6-category attribution; `review` issues an independent code-diff work-order with range binding to `workflow/tasks/<date>-<topic>/code-review.md`; optional JS/TS/Python/Go semantic sandbox `(symbols/freeze/freeze-exports)`.
- **Evolution & Adaptive Context Budgeting**: matches `.agents/notes/prescriptions.json` on gate fail with AST-scoped verify (see `.agents/notes/evolution-architecture.md`); supports `next --review-downgrade "<reason>"`; `dispatch.json` switches (`reviewPolicy.enforceHeterogeneous`, `queuePolicy.enforceQueueBrake`) are single-sourced in `.agents/config/dispatch.json` (see `.agents/notes/project-configs.md`, L3 always requires two distinct reviewers); context prunes to `workOrderContextBudgetChars` (default 1200).

## 🚫 Hard Discipline (violation breaks the protocol)

| Operation | Consequence / machine behavior | Exception |
|---|---|---|
| Directly modify workflow status | $\rightarrow$ bypasses the only migration entry (confirm-doc) | The host never edits frontmatter directly |
| Fabricate/reuse verbatim words | $\rightarrow$ exposed by cross-check against the ledger `confirmations.jsonl` | `--delegated` must be the current conversation's verbatim words |
| Advance while broken | Failures reach the `onFail` budget (verify defaults to 3), stop and hand over to a human | Do not close out while verify is not green |
| Write run files | $\rightarrow$ conflicts with machine facts | The host is read-only |
| Auto-approve human gates | `await-confirm` must relay key points and only `next --delegated` after receiving the user's verbatim go-ahead | Auto-triggering only means stage chaining and skill loading (new-task §1c coupling protocol); human gates are never crossed automatically |
