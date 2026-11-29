---
name: model-upgrade
description: Model upgrade governance — when alias/host model changes, evaluate behavior against sensitive test surfaces, record credentials, document migration before upgrading; never switch models silently.
---

# model-upgrade — Model Upgrade Governance

## Triggers

- Before/after `flow-kit upgrade`, when host configuration model aliases change, or when `--model` explicitly changes role models.
- doctor reports `model drift`: local `model-roles.local.json` does not match the `model` field of installed subagents.
- User says "change model / upgrade model / this model is cheaper".

## Why This Is Not An Ordinary Dependency Upgrade

Model changes alter **behavior**, whereas static gates only prove code still runs. As stated in the Playbook:
Evaluation is the QA of AI-native development; model, prompt, or skill changes must run a fixed task set.

## Steps

1. **Lock baseline**: Confirm current `.agents/config/model-roles.local.json` matches the `model` field of installed subagents.
2. **Run evaluation**: Follow `.agents/skills/eval/SKILL.md` to run A/B evaluation with the new model; cover at least:
   - Skill trigger positive and negative cases;
   - Command confirmation gate order;
   - Role contract (stop immediately on out-of-bounds);
   - One known-answer review sample (`review-method/golden-set.md`).
3. **Record credential**:
   ```bash
   flow-kit run agent-eval.mjs record --pass-rate <0-1> --tasks <N> --model <id> --note "upgrade <old> -> <new>"
   flow-kit run agent-eval.mjs check
   ```
4. **Document migration**: In `workflow/model-upgrades.d/<YYYY-MM>.md`, one line per model:
   `Date | Role | Old | New | Pass Rate | Δ | Flipped Tasks | Rollback Method`.
5. **Upgrade**: Run `flow-kit upgrade --target .`; commit after doctor passes.
6. **Rollback**: Keep a copy of the old `model-roles.local.json`; rollback only modifies local configuration and re-runs `agent-eval check`.

## Red Lines

- Do not set `agent-eval.json` to `advisory: false` and claim "evaluated" without evaluation credentials.
- Do not configure `review` and `code` with the same model while ignoring warnings (`REVIEW_SAME_AS_CODE`).
- Do not silently rewrite user local model configuration; explicit configuration always takes precedence.
