# New Task · Closed-Loop Entry Point

> **⛔ Order**: grade first → create the plan/spec first → confirm each transition (use `--batch` at the first confirmation for multiple L1 documents) → then edit code. Never code first and backfill later.

## 1. Risk Grading (Step 0: Grade Before Routing)

| Lane | Level | Criterion | Confirmation & audit policy |
|---|---|---|---|
| **Coordination lane** | **L1** implementation | Implementation change missing L2/L3 | Single `plan` is the entry (goals / red lines / changes / verification / acceptance). No separate `intent`; `--batch` is L1-only |
<!-- flow-kit:if tier=standard,enterprise -->
| **Defense lane** | **L2** rule/contract | See §L2 closed set (public API / shared contracts) | Synchronous gates: confirm spec $\rightarrow$ confirm plan $\rightarrow$ code; load `api-contract-guard` |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
| **Defense lane** | **L2** rule/contract | See §L2 closed set (public API / shared contracts) | Synchronous gates: confirm spec $\rightarrow$ confirm plan $\rightarrow$ code |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=standard,enterprise -->
| | **L3** data/runtime structure | schema / migration SQL / DI chain / auth & middleware | Same as L2 + mandatory independent spec review; load `db-migration-guard` |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
| | **L3** data/runtime structure | schema / migration SQL / DI chain / auth & middleware | Same as L2 + mandatory independent spec review |
<!-- flow-kit:endif -->

> **Two-question grading**: structural surface (schema / migration SQL / DI / auth pipeline) → L3; contract or shared policy → L2; neither → L1.
> **Question typing**: if verifiable by experiment, code search, or eval, run it first; escalate to the user only for product or preference decisions.

### L2 Touched Surface (Closed Set; Any Hit = L2)

| # | Category | Criterion |
|---|---|---|
| 1 | **Coding authority** | Numbering/naming/encoding rules generated once and consumed across modules |
| 2 | **Shared contract** | Cross-module shared base types / DTO shapes / public interface signatures |
| 3 | **Existing interface semantics** | Behavior changes to existing parameters or endpoints (defaults, clamping, error semantics) |
| 4 | **Global cross-cutting policy** | Error response exits, pagination/validation policy, shared projection keys |

> **Negative examples (L1)**: UI copy/layout tweaks; purely additive endpoints/options without changing existing behavior; single-module internal refactoring with unchanged external contracts.
> **Default**: no red line hit = L1. Under-grading is blocked by `check-loop`.

## 1b. Todo Seeding

After grading and before coding, copy the step titles of the chosen command into your todo list; keep skipped steps with `skip: <reason>`.

## 1c. Stage Coupling Protocol (Load on Entry + Auto-Chaining)

| Stage | Load on entry |
|---|---|
| Plan (intent) | `grilling` (solidify goals/non-goals) |
<!-- flow-kit:if pack=evolution -->
| Plan (intent) · open decisions | `wayfinder` for cross-session open decisions |
<!-- flow-kit:endif -->
| Design (spec) | `grilling` |
<!-- flow-kit:if tier=standard,enterprise -->
| Design (spec) · contracts/schema/design | `api-contract-guard` for contracts; `db-migration-guard` for schema; `codebase-design` / `domain-modeling` as needed |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| Design (spec) · evolution | `arena` as needed |
<!-- flow-kit:endif -->
| Build | `why` / `diagnosing-bugs` for root-cause analysis; `tdd-cycle` for fixes; delegate to `implementer` |
<!-- flow-kit:if tier=standard,enterprise -->
| Build · special cases | `perf` / `visual-parity` / `api-contract-guard` / `db-migration-guard` as needed |
<!-- flow-kit:endif -->
<!-- flow-kit:if pack=evolution -->
| Build · evolution | `dev-tour` on demand |
<!-- flow-kit:endif -->
| Test | `verify-ui` for UI changes; `review-spec` for L2/L3 independent review; `diagnose-and-heal` for gate stalls |
| Deploy | None (checklist + go-live authorization gate) |
| Maintain | `why`; `diagnosing-bugs` for complex faults |
<!-- flow-kit:if tier=standard,enterprise -->
| Review (cross-cutting) | `review-spec`; `interrogate` for high-risk diffs; `blast-radius` for impact scope |
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
| Review (cross-cutting) | `review-spec` |
<!-- flow-kit:endif -->

- **Auto-chaining**: after a stage passes confirmation and lands its trace commit, proceed automatically to `next`; **human confirmation gates are never bypassed**.

## L0 Minimal Path

Eligible only when all hold:
- The user explicitly endorsed it as a small change that needs no plan (e.g. "just a typo", "pure formatting", "do this one directly"), and the wording can be carried on the `L0:` line;
- product surface ≤5 files, misses §1 L2/L3, no data-maintenance SQL execution, no new dependencies/build steps;
- the edit is mechanical: docs / comments / formatting / spelling / rename only, or a micro-fix that does not change existing behavior.

Not L0 (any hit ⇒ at least L1: file a plan and get it approved before editing):
- **new exports, public functions / types / constants, new code files, or added / changed tests** — these expand the behavioral and acceptance commitment surface;
- any user-visible or I/O behavior change;
- vague or blanket authorization ("follow the project workflow", "use your judgment", "ship it fast", "you decide");
- using L0 to paper over a missing plan / confirmation chain.

Flow: grade → edit → `flow-kit run verify.mjs --face`/`--scope` green → single commit with `L0: <mechanical category> · user said "<verbatim>"` in the message body.
Machine face: the commit-msg gate denies L0 when staged paths hit tests, new files, or added `export` lines; if denied, switch to L1 instead of retuning the criterion.

## L1 Fast Track

Leave this page if L2 or L3 is hit (open `.agents/commands/stages.md`). L1 follows these 6 steps:

> **Resume**: in a fresh session, read `.agents/skills/session-resume/SKILL.md` first.

1. **Grade**: confirm L1 per §1 and set `级别: L1` in the plan frontmatter.
2. **Search**: run `flow-kit run kb-search.mjs --scope workflow --module <module> "<keyword>"`; reuse existing specs or record incident lessons when hit.
3. **File plan**: run `flow-kit run fill-plan.mjs --level L1 --topic <topic> --output workflow/plans/<YYYY-MM-DD>-<topic>.md` (add `--lite` when no incident hit and no red lines apply); fill goals, changes, and testable criteria.
4. **Confirm before coding**: run `flow-kit run confirm-doc.mjs <plan> --delegated "<user's verbatim approval>"` to transition `draft → approved` (use `--batch` once across multiple L1 docs; use `--reconfirm` if changing commitments later; if a batch was split, undo the prior single approval with `--revert --delegated "<that release utterance>"` and re-confirm the whole batch with `--batch` — do not hand-edit the status line). For bug fixes, run `flow-kit run fix-task.mjs start` before editing and `stop` after closeout.
5. **Verify**: run `flow-kit run verify.mjs --scope`; run `.agents/skills/verify-ui/SKILL.md` for UI changes; run `flow-kit run agent-eval.mjs check` if modifying `.agents/skills|commands|roles`.
6. **Closeout**: the approved state is kept in the confirmation ledger, so no intermediate commit is required; after implementation and `verify`, run `confirm-doc.mjs` to set `done`, then commit code + plan(done) + confirmation shard + evidence in one commit (when using `.agents/skills/workflow-closeout/SKILL.md`, it commits the doc and evidence only — commit the code separately first).

## 2. Level Sub-Routing

Task routing lives in root `AGENTS.md` §4; fix routing lives in `.agents/commands/maintain.md` §3.

## 3. Intent Exemption Rules

| Scenario | Criterion | Handling |
|---|---|---|
| **Engine surface** | Root `AGENTS.md` §4 engine exemption | Exempt from trio & confirmation gates; Conventional Commits directly |
| **Wiki docs** | Root `AGENTS.md` §4 wiki exemption | Exempt from trio & confirmation gates; commit directly as `docs(wiki)` |
| **Bootstrap changes** | Introducing workflow rules themselves | Exempt from intent; declare `bootstrap` in commit message |

## 4. Closed-Loop Backstop

- Machine gate single source lives in `.githooks/` and `.agents/hooks/`; `--no-verify` is prohibited.
