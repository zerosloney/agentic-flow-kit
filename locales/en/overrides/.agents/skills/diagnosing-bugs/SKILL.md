---
name: diagnosing-bugs
description: Diagnosis loop for hard bugs and performance regressions — build a reproducible red feedback loop, minimise the repro, rank falsifiable hypotheses, probe one variable at a time, then fix and add a regression test; use for diagnose/debug requests or broken, throwing, failing, slow behavior.
---

# Diagnosing Bugs

> Idea source: matt-pocock/skills `diagnosing-bugs`; adapted for this repository's Node ≥22, zero-runtime-dependency workflow and gate conventions.

## Trigger and Boundary

- The user asks to diagnose/debug, or reports something broken, throwing, failing, or slower than expected.
- The fault needs cross-file, cross-layer, timing, or environment evidence; obvious syntax and typo errors go straight to the compiler/Linter fix.
- `why` answers "why is it built this way"; this skill answers "why is it broken now".
- `diagnose-and-heal` owns gate failures, timeline ledgers, prescriptions, and self-healing budgets; this skill owns ordinary code faults. They may run in sequence without replacing each other.

## 0. Redact

Before showing commands, output, or artifacts, replace secrets, tokens, cookies, PATs, and user data with `<REDACTED>`. Prefer environment variables so credentials stay in the environment. When quoting HAR files, logs, or headers, keep only the lines carrying diagnostic signal.

If redaction removes too much signal, state what is missing and ask the user; do not fill the gap with guesses.

## 1. Build a feedback loop

Get one command that can go red because of this bug before reading code to build a theory. Construct the loop in this order:

1. A failing test at a seam that reaches the real call path: unit, integration, or E2E.
2. A `curl` / HTTP script against a running dev server.
3. A CLI invocation with fixture input, diffing stdout against a known-good snapshot.
4. A headless browser script that drives the UI and asserts DOM, console, and network behavior.
5. A replay of a real request, payload, or event log.
6. A minimal harness with only the required service and mocked dependencies.
7. A property or fuzz loop for intermittent wrong output.
8. An automated bisection harness for `git bisect run`.
9. A differential loop between old/new versions or two configurations.
10. When a human must click, copy and edit `.agents/skills/diagnosing-bugs/scripts/hitl-loop.template.mjs` to collect observations through a structured loop.

Tighten the loop once it exists:

- Cut setup and unrelated scope until execution takes seconds.
- Assert the user's exact symptom, not merely "the process did not crash".
- Pin time, RNG seeds, filesystem, and network to remove noise.

For nondeterministic faults, aim for a higher reproduction rate rather than one clean repro: repeat, parallelise, stress, and narrow timing windows until the failure is frequent enough to debug.

When no loop is possible, stop and list what was tried. Ask for access to a reproducing environment, a redacted artifact (HAR, log, core dump, timestamped recording), or permission to add temporary production instrumentation. Do not enter hypothesis generation without a loop.

**Completion criterion**: one command has actually run and its redacted output shown; it drives the real bug path, can catch the user's symptom, is deterministic or reproduces often enough, and can run unattended by the agent.

## 2. Reproduce and minimise

Run the loop and confirm the failure matches the user's report rather than a nearby fault. Capture the original symptom: exact error, wrong output, or measured slowdown.

Remove one input, caller, config, data item, or step at a time, rerunning after each cut. Keep only elements required for the red result. The minimal repro shrinks the hypothesis space and seeds the regression test.

**Completion criterion**: the fault reproduces reliably, and removing any remaining element makes the loop green.

## 3. Rank falsifiable hypotheses

Write 3–5 ranked hypotheses before testing the first one. Each hypothesis must make a prediction:

> If <X> is the cause, changing <Y> will remove the symptom; or changing <Z> will make it worse.

Delete or sharpen hypotheses without an observable prediction. Show the ranked list to the user so domain knowledge can re-rank it; if the user is away, continue with the current order.

**Completion criterion**: every hypothesis has an observable prediction, and at least one can be distinguished by a single-variable experiment.

## 4. Instrument one variable at a time

Map each probe to one prediction and change one variable at a time. Prefer:

1. Debugger / REPL inspection when available: one breakpoint beats ten logs.
2. Targeted logs at boundaries that distinguish hypotheses.
3. Avoid "log everything and grep".

<!-- flow-kit:if tier=standard,enterprise -->
Tag debug logs with a unique prefix such as `[DEBUG-a4f2]` so cleanup is one grep. For performance regressions, establish a baseline first with a timing harness, `performance.now()`, profiler, query plan, or differential benchmark; measure before fixing and retest one variable at a time per the `perf` skill.
<!-- flow-kit:endif -->

**Completion criterion**: at least one hypothesis is confirmed or rejected, with evidence pointing to a concrete code path, data item, or environment condition.

## 5. Fix and add the regression test

When a correct seam exists, turn the minimal repro into a failing test before fixing:

1. Write the regression test where it reproduces the real call pattern.
2. Run it and confirm red for the original symptom.
3. Apply the minimal fix.
4. Run it and confirm green.
5. Rerun the original, unminimised Phase 1 loop.

When the only seam is too shallow to reproduce the full chain, do not manufacture false confidence. Record "the architecture lacks a seam that can lock this bug down" and route it back to Design / Review.

**Completion criterion**: the original loop no longer reproduces; the regression test passes, or the missing seam and follow-up are explicitly recorded.

## 6. Cleanup and report

Before declaring done, verify:

- [ ] The original loop passes.
- [ ] The regression test passes, or the missing seam is documented.
- [ ] All `[DEBUG-...]` instrumentation is removed.
- [ ] Throwaway prototypes are deleted or moved to a clearly marked debug location.
- [ ] The commit / PR description names the confirmed root cause for the next debugger.

Report in this order: symptom / loop / root cause / fix / regression evidence / uncovered. Mark checks that did not run as unrun; never present inference as a result.
