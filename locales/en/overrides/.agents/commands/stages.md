---
description: "L2/L3 staged flow (four-in-one): Plan files intent → Design drafts spec → Build drafts plan + implements code → Test static gates + UI verification + review + closeout; L1 uses the new-task.md fast track"
stage:
  - Plan
  - Design
  - Build
  - Test
triggers:
  - "start an intent"
  - "file an intent"
  - "start a spec"
  - "continue with the spec"
  - "intent reviewed"
  - "walk through the spec"
  - "start a plan"
  - "spec is fine"
  - "start writing"
  - "get to work"
  - "plan is good"
  - "run verify"
  - "changes done"
  - "run verify and see"
  - "verify it"
delegation:
  - role: independent-reviewer
    instructions: .agents/roles/independent-reviewer.md
    when: L2 / L3 spec draft complete and before user confirmation (Design §3); L2 or L3 changes complete and diff fixed (Test §4)
    required: true
    attach:
      - acceptance criteria of the same-named spec
      - fixed git range: git rev-parse <baseline> resolves, and git diff <baseline>...<HEAD> is non-empty
      - level is L2 or L3
      - new session, not the same context as the implementation
      - conclusion's first line is `reviewed by <model name>`
      - persistence line written by the main agent into the document's "Confirmation and Review" per .agents/roles/independent-reviewer.md
      - do not modify any repository file
  - role: ui-verifier
    instructions: .agents/roles/ui-verifier.md
    when: UI changes involved and static gates have passed
    required: true
    fallback: main
  - role: test-designer
    instructions: .agents/roles/test-designer.md
    when: L2/L3 after the plan draft, before user confirmation (Build §1); advisory — a skip must record a one-line self-perform reason in the plan's "Verification Approach / Verification Plan" section
    required: false
    fallback: main
    attach:
      - same-named intent/spec/plan trio + touch-surface list (modules/interfaces/data flows)
      - deliverables = case list + coverage-gap statement; conclusions land in the plan's "Verification Approach / Verification Plan" section, backfilled by the main agent
  - role: implementer
    instructions: .agents/roles/implementer.md
    when: plan and change-file list both confirmed, and the work-package boundary meets the role contract
    required: false
    fallback: main
approval_required: true
next: chapter order Plan → Design → Build → Test; after Test, L2/L3 merge (PR review merge) → .agents/commands/deploy.md; L1 → .agents/commands/new-task.md §L1 Fast Track
---

L1 tasks run directly in `.agents/commands/new-task.md` §L1 Fast Track; these four chapters (Plan → Design → Build → Test) serve L2/L3 staged workflows only.

# Plan · L2/L3 File Intent

Load `.agents/commands/new-task.md` §1c Plan skills. Keep the level already determined by `new-task.md`.

## 1. Admission & Search
1. **Shortcut / re-entry**: check `workflow/intents/` for an existing same-topic doc; if terminal follow `next`, if in-flight align with `git status`.
2. **Similar-case search**: run `flow-kit run kb-search.mjs "<keyword>" --scope workflow --type intents,plans,specs` and review existing conclusions.

## 2. Draft Intent
1. **Generate draft**: `flow-kit run fill-intent.mjs --module <module> --level <L2|L3> --topic <topic> --output workflow/intents/<date>-<topic>.md --notes "<note>"`
2. **Fill in**: context (or link external Jira/Issue URL), goals/non-goals, constraints, impact surface, touched red lines, and numbered acceptance criteria (`A1..An`).

## 3. Confirm & Land
1. **HALT**: output the full draft for user approval.
2. **Transition**: run `flow-kit run confirm-doc.mjs <intent> --delegated "<quote>"` (`draft → approved`) and commit separately as `docs(workflow)`.
3. **Helper**: use `grilling` to sharpen requirements.

# Design · Draft Spec

Load `new-task.md` §1c Design skills.

## 1. Admission & Guards
- **No L1**: return L1 tasks to `.agents/commands/new-task.md` §L1 Fast Track.
<!-- flow-kit:if tier=standard,enterprise -->
- **L2**: load `.agents/skills/api-contract-guard/SKILL.md` for public contract changes.
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=standard,enterprise -->
- **L3**: load `.agents/skills/db-migration-guard/SKILL.md` for schema/migration changes.
<!-- flow-kit:endif -->

## 2. Draft Spec
**Required inputs**: read root `AGENTS.md` and touched subdirectory `AGENTS.md` files.
<!-- flow-kit:if pack=wiki -->
**Supplementary input (wiki pack)**: also search `wiki/INDEX.md` for related topics when present.
<!-- flow-kit:endif -->
1. **Check before create**: revise any existing spec covering the same feature in place.
2. **Generate draft**: `flow-kit run fill-spec.mjs --level <L2|L3> --topic <topic> --output workflow/specs/<date>-<topic>.md`.
3. **Fill core sections**: behavior, data flow, system changes, constraint compliance mapping, acceptance criteria (linked to `A1..An`), and risk assessment.
4. **Ambiguity scan**: fill all 6 dimensions in "歧义清单" (state/boundaries, data policy, failure paths, contract symmetry, existing data, testability); experiment first where possible and clear `待澄清` before confirmation.
5. **Premise interrogation**: fill "前提质询" listing interpretive assumptions and counter-questions (or write "no key premises" + reason).
6. **Tradeoff exploration**: for non-obvious architectural forks, spin up at most 2 read-only subagent explorations to compare options.

## 3. Independent Review & Confirm
1. **Mandatory independent review**: delegate to `.agents/roles/independent-reviewer.md`; fix findings in §2 if rejected.
2. **HALT & transition**: present the full spec for approval, verify ambiguity & premise tables are complete, then run `confirm-doc.mjs` (`draft → approved`) and commit `docs(workflow)`.

# Build · Draft Plan + Code

Load `new-task.md` §1c Build skills.

## 1. Draft & Confirm Plan
1. **Create & fill**: run `fill-plan.mjs` or copy `workflow/plans/_TEMPLATE.md`, filling changes, task breakdown (`文件` / `判据` / `切片` / `依赖` / `风险` / `留痕`), order, and verification plan.
2. **Test design (advisory)**: optionally delegate `.agents/roles/test-designer.md` before confirmation (record reason if skipped).
3. **HALT & commit**: present the full plan, run `confirm-doc.mjs` (`draft → approved`), and commit `docs(workflow)`.

## 2. Change List & Overview
1. **Pitfall search**: `flow-kit run kb-search.mjs --scope workflow --module <module> "<keyword>"`.
<!-- flow-kit:if pack=evolution -->
2. **Overview (when `evolution` pack is enabled)**: run `gen-dev-tour.mjs --strict` and `auto-tour.mjs` per `.agents/skills/dev-tour/SKILL.md`.
<!-- flow-kit:endif -->
3. **HALT**: confirm the concrete file change list and backfill it into the plan.

## 3. Implement & Self-Verify
1. **Session re-entry**: reconcile plan checkboxes with `git status` / `git diff` before coding.
2. **Drive tasks**: advance along dependency frontier, checking off tasks with traces immediately; delegate bounded slices to `.agents/roles/implementer.md`. **Slice criterion (advisory)**: default ≤5 product files and ≤400 diff lines per task; split or justify under "风险".
<!-- flow-kit:if tier=standard,enterprise -->
3. **Discipline & change control**: follow `.agents/skills/tdd-cycle/SKILL.md`, `.agents/skills/api-contract-guard/SKILL.md`, and `.agents/skills/db-migration-guard/SKILL.md`; HALT before deviating from approved scope.
<!-- flow-kit:endif -->
<!-- flow-kit:if tier=lean -->
3. **Discipline & change control**: follow `.agents/skills/tdd-cycle/SKILL.md`; HALT before deviating from approved scope.
<!-- flow-kit:endif -->
4. **Scope & safe edits**: verify with `flow-kit run check-scope.mjs workflow/plans/{name}.md --strict`; update workflow docs with `flow-kit run rewrite-file.mjs`.

# Test · Static Gates + Verification + Closeout

Load `new-task.md` §1c Test skills.

## 1. Static Gates
1. **Run verify**: `flow-kit run verify.mjs` (commands sourced from `.agents/hooks/commit-check.config.json`; pass `--full` for cross-surface or release checks).
2. **Failures**: HALT and return to Build on any failure; diagnose via `diagnose-and-heal` or `diagnosing-bugs`. Flaky tests that fail on full run and pass only in isolation must be fixed before closeout.
3. **Behavior eval**: run `flow-kit run agent-eval.mjs check` when modifying `.agents/skills|commands|roles` or model configs. Wrap bug-fix windows with `fix-task.mjs start` / `stop`.
<!-- flow-kit:if pack=evolution -->
   - Score via `.agents/skills/eval/SKILL.md` if needed.
<!-- flow-kit:endif -->

## 2. DB Smoke & UI Verification
- **DB smoke**: verify schema and liveness endpoints when DB configuration changes (details in `.agents/notes/runtime-env.md`).
- **UI verification**: run `.agents/skills/verify-ui/SKILL.md` whenever frontend files change after static gates pass.

## 3. Independent Review (L2/L3 Mandatory)
- Delegate read-only diff review to `.agents/roles/independent-reviewer.md` on a fixed git range; fix rejections in Build and re-verify.

## 4. Closeout
1. Follow `.agents/skills/workflow-closeout/SKILL.md`.
2. Check off `intent` criteria with evidence and transition both `intent` and `plan` to `done` (or `incident` `open → fixed → closed`).
<!-- flow-kit:if pack=audit -->
3. If audit ledgers are enabled, update `workflow/delegations.md` and `workflow/papercuts.md` and run `flow-kit run agg-delegations.mjs --write`.
<!-- flow-kit:endif -->
4. Proceed to `.agents/commands/deploy.md` for release/merge checklist if applicable.

## 🚫 Prohibitions
| Operation | Machine behavior | Exception |
|---|---|---|
| Direct frontmatter status edit | Transition rejected | Must use `confirm-doc` |
| Confirming with unresolved ambiguities or empty premises | `confirm-doc` rejects | Resolve and document basis first |
| Checking criteria without evidence | `check-loop` blocks | Attach test/command/evidence path |
