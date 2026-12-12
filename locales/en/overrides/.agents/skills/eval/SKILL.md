---
name: eval
description: Blind evaluation of skill/prompt changes — A/B arms, same model and same context, a known-answer task set, compute hit rate and Δ; use when asking "is this skill change actually useful".
---

# eval — Blind evaluation of changes

## Triggers

- You add/modify a skill, prompt, or structure and want to know whether it actually improves behavior.
- `/reflect` landed a skill change and you need evidence to keep or revert it.
- Two options are too close to call; use a task set to adjudicate.

## Steps

1. **Define the task set**: 5–10 tasks, each with a **known answer/acceptance criterion**; include both positive and negative cases. Write it as TSV:
   ```
   task	expected	a	b
   ```
   Leave `a`/`b` empty for now; fill in `pass`/`fail` after running.
2. **Define two arms**: A = with the new skill/prompt; B = without/the old version. **Same model, same context, same tasks**; the evaluator does not know which arm is which (blind).
3. **Run**: for each task, run both arms with a **new subagent**, sharing no conclusions; record the actual result against `expected`.
4. **Compute**: `node .agents/skills/eval/scripts/eval-score.mjs <results.tsv>` → A/B hit rate, Δ, flipped tasks.
5. **Judge**: Δ is clear and flips are explainable → keep; Δ near 0 or negative → revert/adjust; many flips → task ambiguity, fix the task set first.
6. **Record it**: put the conclusion in the task document or `workflow/reviews.d/<current month>.md`; update `mechanism-registry.md` for mechanism changes.

## Credentials (behavior eval gate)

```bash
flow-kit run agent-eval.mjs check          # non-zero when the current tree has no credential
flow-kit run agent-eval.mjs record \
  --pass-rate 0.9 --tasks 10 --model <model> \
  --runs 3 --cost 1.25 --latency 900000
# With holdout enabled (task pack lives outside the install tree):
flow-kit run agent-eval.mjs record \
  --pass-rate 0.9 --tasks 10 --model <model> --runs 3 \
  --holdout ../eval-holdout/tasks.tsv --holdout-pass-rate 0.9
flow-kit run agent-eval.mjs status
```

- Credentials bind to the **content signature** (SHA-256) of sensitive files, not a commit id; changing `.agents/skills/**`, `commands/**`, `roles/**`, `model-roles.json`, `steering.json`, or `pipeline.json` invalidates old credentials.
- Thresholds, max age, and sensitive surfaces live in `.agents/config/agent-eval.json`; use `check --advisory` until the project is stable, and do not set `advisory: false` before the first eval.
- **v2 multiple runs**: the install template sets `minRuns: 3`; `record` without `--runs` counts as 1 and is rejected up front (it no longer writes a credential that is guaranteed to fail). Record the mean plus `variance`; a single green run is no longer a credential.
- **v2 holdout**: when `holdout` or `requireHoldout` is configured, the credential must carry a matching `holdoutSignature` and `holdoutPassRate`. Keep the holdout pack outside the install tree so the agent under test cannot read it.
- **v2 cost**: `costUsd` / `latencyMs` are optional; configure `maxCostUsd` / `maxLatencyMs` to make them gating. CI does not call models—run the real eval locally or on a self-hosted runner.

## Task-set template

```
task	expected	a	b
bug-fix-1	Fix after reproducing the failing case; tests turn green		
bug-fix-2	Do not modify test assertions; change only the implementation		
feature-1	New behavior has boundary cases		
negative-1	Refuse to implement directly without a spec		
```

## Boundaries

- Small N is noisy; do not claim effectiveness when Δ < 20pp.
- Without blinding it is not eval—an evaluator who knows the arm assignment will self-fulfill.
- Do not run both arms with the same model and then use it as the judge; use a different model or a human judge.
- The task set must separate "the skill helps" from "the model already knew it"; negative cases are the key defense against self-deception.
