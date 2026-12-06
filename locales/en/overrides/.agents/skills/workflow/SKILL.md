---
name: workflow
description: Workflow & pipeline management: status inspection, step execution (step/next), start runs, abort, watchdog checks, closure check (check), index build, board, archive, task drafts (new), scope sandbox (scope), test impact selection (test-impact), and handoff cards (handoff).
---

# workflow — Workflow and Pipeline Status Inspection and Specification Verification

Responsible for status observation, orchestration contract verification, and task index rebuilding for target project workflows (`workflow/`) and automated pipelines (`.agents/pipelines/`).

## Triggers and Use Cases

- **Status inspection**: User requests "check workflow status", "what tasks are in flight", "what stage is pipeline at", "workflow progress".
- **Orchestration audit**: After modifying or creating pipeline scripts, requests to "check workflow", "validate pipeline specs", "verify orchestration script".
- **Index regeneration**: After manually adjusting or migrating task documents, requests to "refresh workflow index", "rebuild task projections", "regenerate INDEX.md".

## Core Commands

All commands support both `flow-kit workflow` and its alias `flow-kit pipeline`:

### 1. Status inspection (`flow-kit workflow status`)

```bash
flow-kit workflow status [--target <dir>] [--json]
```

- **Data sources**: Scans `workflow/{intents,specs,plans,incidents}` for documents in active states (single source: `workflow-enums.txt`), and `.agents/cache/pipeline-runs/*.json` records.
- **Output**:
  - Active document list (type, name, status, level, title, relative path).
  - In-flight pipeline runs (runId, stage, stopType, inFlight flag, requirement summary, and update timestamp).
  - Archived document count and historical execution count.

### 2. Specification and closure check (`flow-kit workflow check`)

```bash
flow-kit workflow check [--target <dir>] [--strict] [--json]
```

- **Check scope**:
  1. **Orchestration specifications**: Scans `.agents/pipelines/*.md`, validating frontmatter fields (name, stage, triggers, approval_required, next), stage validity, and instruction reachability.
  2. **State machine closure contract**: Verifies that pipelines have explicit terminal states and error branches, with no deadlocks, dangling jumps, or undefined stages.
  3. **INDEX consistency**: Validates that `workflow/INDEX.md` is strictly consistent with on-disk active documents without state drift.
- **Options**: `--strict` upgrades advisory warnings (W1-W4) to failure (exit 1), suitable for CI quality gates; `--json` outputs machine-readable JSON results.

### 3. Index and task projection build (`flow-kit workflow build`)

```bash
flow-kit workflow build [--target <dir>] [--dry-run] [--json]
```

- **Action**: Aggregates `workflow/` documents, confirmation shards (`.agents/confirmations.d/`), and task states to regenerate the active layer index and board task projections in `workflow/INDEX.md`.
- **Options**: `--dry-run` previews diffs in memory without writing to disk; `--json` outputs build statistics.

### 4. Live board dashboard (`flow-kit workflow board`)

```bash
flow-kit workflow board [--port <n>] [--no-open] [--json]
```

- **Action**: Probes or starts the local read-only live task dashboard server (HTTP + SSE), serving `.agents/board/index.html`.
- **Features**: Idempotent reuse if already running; auto-restart if board assets changed; graceful fallback if port is occupied.
- **Options**: `--port <n>` sets port (default: 8933); `--no-open` suppresses browser auto-open; `--json` outputs status, URL, and PID.

### 5. Batch terminal document archiving (`flow-kit workflow archive`)

```bash
flow-kit workflow archive [--window <days>] [--execute] [--json]
```

- **Action**: Scans `workflow/{intents,specs,plans,incidents}` for terminal documents (done/closed/superseded/cancelled) and moves matching document families into `workflow/archive/<month>/<type>/`. An incident in `fixed` is an active intermediate state (“fix landed, awaiting close-out verification”) and is not an archive candidate.
- **Safety guarantee**: Default mode is dry-run preview; physical migration via `git mv` requires explicit `--execute`.
- **Options**: `--window <days>` sets retention window (default: 21 days); `--execute` applies changes to disk; `--json` outputs candidate families.

### 6. Task scaffolding (`flow-kit workflow new`)

```bash
flow-kit workflow new --topic <kebab-case> [--level <L0|L1|L2|L3>] [--type <plan|intent|spec|incident>] [--module <name>] [--lite] [--dry-run] [--force] [--json]
```

- **Aliases**: `flow-kit workflow init-task`, `flow-kit workflow create`.
- **Action**: Automates generation of standardized Markdown task drafts adhering to restricted frontmatter schemas (written to `workflow/{plans,intents,specs,incidents}/YYYY-MM-DD-<topic>.md`).
- **Rules and guarantees**:
  1. **Strict English kebab-case naming**: `--topic` strictly validates lowercase alphanumeric and hyphens (e.g. `user-avatar-upload`), preventing Chinese characters or spaces in filenames.
  2. **Level-driven routing**: L0/L1 defaults to plan (single entry mode, supports `--lite` 3-section plan); L2/L3 defaults to intent (intent $\to$ spec $\to$ plan). Document type can be explicitly specified via `--type`.
  3. **Automated module discovery**: Reads `.agents/config/workflow-modules.txt` and populates the dominant module to prevent omissions and naming drift.
  4. **Collision prevention**: Aborts if a file with the same date and topic exists unless `--force` is specified.
- **Options**: `--dry-run` previews file path, frontmatter, and body structure; `--json` outputs machine-readable results with paths and metadata.

### 7. Pipeline stepping, lifecycle, and watchdog guardrails (`flow-kit pipeline step / start / abort / watchdog`)

```bash
# 1. Start pipeline: initialize run from user requirement
flow-kit pipeline start "<requirement>" [--hint <hint>] [--step] [--force-queue]

# 2. Step / resume: advance state machine to next phase boundary or resume
flow-kit pipeline step [--run <id>] [--triage <work-order>] [--delegated <quote>] [--files <files>] [--parallel <list>] [--retry <cap>] [--gate <gate>]
# Alias:
flow-kit pipeline next ...

# 3. Abort: safely abort an active run and mark documents
flow-kit pipeline abort --run <id> [--to superseded|cancelled] [--delegated <quote>]

# 4. Watchdog & circuit break: detect deadlocks, heartbeat timeouts, or trigger emergency circuit break
flow-kit pipeline watchdog [--strict] [--circuit-break <runId>] [--reason <reason>] [--json]
```

- **Guarantees & Guardrails**:
  1. **Deterministic stepping (`step` / `next`)**: Advances the pipeline state machine with pause boundaries at each phase transition, preventing uncontrolled agent loops. Supports `--delegated` for human approval quotes and `--gate` for focused gate verification.
  2. **Safe abort (`abort`)**: Safely terminates a run when requirements change or errors occur, marking related documents as superseded or cancelled.
  3. **Health inspection & deadlock detection (`watchdog`)**: Scans active runs for consecutive gate failures, heartbeat timeouts (>15 mins), and global stop signals (`.agents/stop.signal`).
  4. **Emergency circuit break (`watchdog --circuit-break <runId>`)**: Atomically aborts runs trapped in unrecoverable loops and updates state files immediately.

### 8. Scope Guardrails & Semantic Sandbox (`flow-kit workflow scope` / `diff-scope`)

```bash
# Auto-detect active Plan (draft / approved only, from the workflow-enums single source)
flow-kit workflow scope [--base <sha>] [--staged] [--strict] [--json]

# Explicitly specify Plan path
flow-kit workflow scope workflow/plans/YYYY-MM-DD-my-task.md [--strict] [--json]

# Pipeline alias
flow-kit pipeline diff-scope ...
```

- **Action & Verification Mechanism**:
  1. **Declared Touch-Set Reconciliation**: Parses the `Scope`, `Changes`, `Tasks`, or `Verification` sections of the active or specified Plan document to extract declared file whitelists and path patterns.
  2. **Diff Scope Audit**: Scans staged changes or git diff from `--base` baseline, identifying any unapproved out-of-scope file modifications.
  3. **Semantic Sandbox Analysis**: Automatically runs AST static analysis when the Plan defines symbol-level rules, blocking unauthorized export/API modifications.
  4. **Blast Radius Evaluation**: Calculates blast radius risk level (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`) based on out-of-scope files, sandbox violations, and modification volume.
- **Options**: `--base <sha>` specifies comparison baseline; `--staged` checks staged files only; `--strict` exits 1 if violations or out-of-scope files are detected (suitable for CI quality gates or pre-step checks); `--json` outputs structured audit results.

### 9. Smart Test Impact Selection and Dynamic Test Routing (`flow-kit workflow test-impact` / `impact-tests` / `test-target`)

```bash
# Auto-detect test impact based on Git diff or active Plan scope
flow-kit workflow test-impact [--base <sha>] [--staged] [--strict] [--run] [--json]

# Explicitly specify modified files
flow-kit workflow test-impact --files "src/core/parser.js,src/index.js" [--run] [--json]

# Predict impact set from declared Plan scope before implementation
flow-kit workflow test-impact --plan workflow/plans/YYYY-MM-DD-my-task.md [--run] [--json]

# Pipeline aliases
flow-kit pipeline impact-tests ...
flow-kit pipeline test-target ...
```

- **Action & Analysis Mechanism**:
  1. **Smart Input Resolution**: Supports explicit files (`--files`), Plan declared scope (`--plan`), current Git diff (working copy, `--staged`, or relative to `--base`), and automatically detects active Plans when the working tree is clean to predict test impact early.
  2. **Multi-Language Dependency Tracing**: Recursively traverses direct and transitive impact paths across JS/TS, Python, and Go codebases via static AST and import analysis, pinpointing affected test files.
  3. **Acceleration Evaluation & Safety Fallback**: Calculates test filtering acceleration ratio (`acceleration`); safely falls back to full test suite execution when core infrastructure (e.g. package.json, tsconfig, CI workflows) is modified, unmapped files are detected, or imports cannot be resolved.
  4. **One-Click Selective Execution**: Supports `--run` to automatically adapt the detected test runner (e.g. `node --test`, `pytest`, `go test`, or `npm test`) to execute selected tests and propagate exit status.
- **Options**: `--files <a,b>` explicitly specifies changed files; `--plan <path>` specifies plan; `--base <sha>` sets Git baseline; `--staged` checks staged files only; `--run` executes the selected tests; `--strict` exits 1 when safety fallback is triggered; `--json` outputs machine-readable dependency and impact topologies.

### 10. Context Convergence and Task Handoff Cards (`flow-kit workflow handoff` / `card` / `sheet`)

```bash
# Auto-generate handoff card based on active Plan and Git changes
flow-kit workflow handoff [--summary "<summary>"] [--assumptions "<assumptions>"] [--todos "<todos>"] [--strict] [--json]

# Specify target Plan and output path (supports dry-run preview)
flow-kit workflow handoff --plan workflow/plans/YYYY-MM-DD-my-task.md --out workflow/handoffs/custom-card.md --dry-run

# List historical handoff cards or inspect card content
flow-kit workflow handoff list
flow-kit workflow handoff show [id-or-path]

# Pipeline aliases
flow-kit pipeline handoff ...
flow-kit pipeline card ...
flow-kit pipeline sheet ...
```

- **Action & Convergence Mechanism**:
  1. **State & Scope Extraction**: Automatically locates the active Plan (or `--plan`), extracts background goals, open/completed checklist items, and queries Git status to identify touched files (Touch-Set).
  2. **Security Taint Scanning**: Runs secret leak and instruction injection detection across summaries, assumptions, todos, and full card content; rejects tainted content with exit 1 (`CONTEXT_TAINTED`) under `--strict`.
  3. **Structured Markdown Card Persistence**: Generates standardized Markdown cards in `workflow/handoffs/` with strict YAML frontmatter, touch-sets, architectural constraints, checklist progress, and a ready-to-use **session resumption prompt**.
  4. **Zero-Loss Context Handoff**: Allows incoming agents or sessions to resume execution seamlessly without rescanning the full codebase or hallucinating unfinished tasks.
- **Options**: `--plan <path>` specifies plan; `--run <id>` links pipeline run; `--from <role>` / `--to <role>` records handover roles; `--summary` / `--assumptions` / `--todos` explicitly injects critical context; `--strict` blocks on taint violations (exit 1); `--dry-run` previews card without disk writes; `--json` outputs structured card metadata.

## Coordination with Workflow Mechanisms

1. **Coordination with `workflow-closeout`**:
   - Before close-out: Run `flow-kit workflow check` to ensure family documents (intents/specs/plans/incidents) adhere to specifications.
   - After close-out: Run `flow-kit workflow build` to refresh the index and ensure closed items are moved out of the active layer.
2. **Coordination with automated executor `pipeline-run`**:
   - Run `flow-kit workflow status` at any point to inspect state machine breakpoints and stop reasons (e.g., `PIPELINE-STOP await-confirm`).
3. **Coordination with `session-resume`**:
   - Upon entering a new session or resuming work, run `flow-kit workflow status` first to rapidly construct complete context and avoid duplicate document creation.
4. **Coordination with scope guardrails `workflow scope`**:
   - Run `flow-kit workflow scope --strict` before pipeline step transitions or close-out to guarantee that modified files and symbols strictly stay within the Plan's declared touch-set and semantic sandbox.
5. **Coordination with dynamic test impact selection `workflow test-impact`**:
   - Before commits and step transitions: Run `flow-kit workflow test-impact --run` for sub-second feedback on tests impacted by current changes, dramatically reducing cycle time.
   - CI gates & Step guardrails: Combine with `--strict` as a high-frequency fast gate, executing targeted tests for regular feature changes and safely falling back to full suites when infrastructure changes are detected.
6. **Coordination with session compression and handoff cards `workflow handoff`**:
   - Before session compaction or shift handover: Run `flow-kit workflow handoff --strict` to synthesize active Plan progress and Git touch-sets into a taint-free handoff sheet.
   - Session resumption and cross-agent collaboration: Use `flow-kit workflow handoff list` and `flow-kit workflow handoff show` to immediately inspect and inherit prior task context, executing the embedded resumption prompt for instant recovery.
