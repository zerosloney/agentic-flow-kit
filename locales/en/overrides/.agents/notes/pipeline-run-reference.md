# pipeline-run Reference Manual

Detailed runtime options, TUI shortcuts, debugging modes, and budgeting rules moved out of `.agents/commands/pipeline-run.md`.

## 1. Terminal Inspection (`inspect`) & TUI Dashboard (`dashboard` / `watch`)

- **`inspect [target]`**: Formatted preview of artifacts, work-orders, gate failures, or risk reports (`--json` outputs raw structure):
  - `inspect`: current core artifact or work-order;
  - `inspect intent|spec|plan|api`: specific artifact type;
  - `inspect work-order` (or `wo`): active work-order details and failure logs;
  - `inspect problems` / `inspect risk`: gate failure or risk intercept reports;
  - `inspect <path>`: any relative Markdown file.
- **TUI Shortcuts**: `V` toggles stage flow and inspect view; `W` jumps to work-order; `P` jumps to gate failures; inside inspect view, `1-5`/`Tab` cycles tabs, `▲/▼`/`j/k` scrolls, `Esc`/`B` returns.

## 2. Single-Step Debugging, Resume & Parallel Gates (R3-5)

- **Single-step (`--step`)**: pauses at stage transitions (`PIPELINE-STOP step <runId> <stage>`); `next --step` continues stepping, `next` resumes full speed.
- **Gate isolation**: `flow-kit run pipeline-run.mjs gate <script.mjs> [--run <id>] [--retry <0-5>]` debugs a standalone gate; `next --gate <script.mjs>` and `--interactive-gate` target a specific verify gate.
- **Resume & retries**: persists `inFlight` before gates so `next` recovers automatically or via `resume --run <id>`; `docsCommit` is idempotent if HEAD shares the subject. `next --retry <0-5>` retries verify only without bypassing `--files`.
- **Parallel branches**: `next --parallel "check-a.mjs,check-b.mjs"` runs extra gate script names concurrently with `verify.mjs`.
- **Stage artifact contracts**: missing/empty `stageArtifacts` entries in `.agents/config/pipeline.json` (`spec-confirm`/`plan-confirm`/`verify`/`closeout`) stop with `gate-fail`; optional `{apiDocs}` resolves to `api.md` across all kinds.

## 3. Failure Routing, Independent Code-Diff Review & Evolution (R6-1 / R6-2)

- **Failure routing**: `onFail` in `pipeline.json` configures `{to, retry}` (`verify → fix`, `retry: 3`), tracked via `retries` / `nextTarget`; Smart Fix classifies failures into 6 categories with targeted fix hints.
- **Code-diff review (`review → code-review`)**: writes "Review baseline SHA" and range `base..head` into `workflow/tasks/<date>-<topic>/code-review.md` ("Confirmation and Review"), gated via `stageArtifacts`; rejection routes to `fix` and re-verifies.
- **Semantic sandbox (optional)**: annotate plan paths with `(symbols: x; freeze: y; freeze-exports)` for JS/TS/Python/Go; enforced by `next --files`.
- **Evolution integration**: matches `.agents/notes/prescriptions.json` on failure; TIA incremental test suggestions are advisory and formal verification still runs the full suite; L3 endorsements live in `.agents/endorsements.d/` (see `.agents/notes/evolution-architecture.md`).

## 4. Review Downgrade & Work-Order Context Budget

- **Review downgrade**: declare downgrade in document review metadata or run `next --review-downgrade "<reason>"` to record a `review-downgrade` warning without blocking when an external model is exhausted.
- **Context pruning**: prunes dispatch context against `workOrderContextBudgetChars` (default 1200) in `.agents/config/dispatch.json`: top 4 deduped `relatedDocs`, top 3 `kbHits` (<=120 chars each), folded `stderrTail` (top 3 + bottom 5 lines, <=400 chars), plus attached `budget` metrics.
