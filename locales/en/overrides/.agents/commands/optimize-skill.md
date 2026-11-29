---
description: "Self-optimizing evolution flywheel for skill assets: extract defect patterns from historical prescriptions, execute shadow A/B twin-arm arbitration, and land updates with zero regression"
stage: maintain
triggers:
  - "optimize-skill"
  - "skill evolution"
  - "optimize skill"
  - "skill arbitration"
approval_required: true
next: .agents/commands/pipeline-run.md
---

# optimize-skill · Skill Asset Self-Optimization Evolution Flywheel

Driven by the `skill-optimizer.mjs` module, this command implements the skill evolution architecture. It extracts skill defects from historical self-healing prescriptions and failure patterns, generates candidate optimization variants, and arbitrates them in an isolated shadow sandbox via A/B twin-arm evaluation to achieve self-evolution of skill assets under guaranteed zero regression.

---

## 1. Core Operating Commands

### 1.1 Extract Skill Patch Suggestions from Historical Prescriptions
```bash
# Scan historical prescriptions and failure cases to generate evolution recommendations and patch candidates for a specific skill
flow-kit run skill-optimizer.mjs extract --skill <skill-name> [--min-failures 3]
```

### 1.2 Execute Shadow Sandbox A/B Twin-Arm Arbitration
```bash
# Compare the evaluation performance of baseline skill (A) and candidate skill (B) in an isolated shadow sandbox
flow-kit run skill-optimizer.mjs arbitrate --skill <skill-name> --candidate <candidate-path>
```
Outputs an arbitration scorecard:
- **Baseline Metrics**: Pass rate, execution duration, token consumption;
- **Candidate Metrics**: Historical defect fix rate, net performance gain;
- **Regression Check**: Zero regression assertion across all baseline test cases.

### 1.3 Safely Apply Winning Skill with Zero Regression
```bash
# Upon user confirmation, safely apply the winning candidate back to the main skill repository
flow-kit run skill-optimizer.mjs apply --skill <skill-name> --winner candidate
```

---

## 2. Evolution Flywheel Working Mechanism

1. **Defect Pattern Extraction**:
   Analyze recurring failure patterns and successful prescriptions in `.agents/prescriptions.json` to identify blind spots or ambiguous directives in skill documentation.
2. **Candidate Generation (Variant Generation)**:
   While preserving the skill's original architectural constraints, inject prerequisite checks, clarify edge-case boundaries, or optimize prompt instructions.
3. **Shadow Twin-Arm Arbitration**:
   Concurrently run golden benchmark suites in an isolated shadow workspace.
4. **Zero-Regression Gate (One-Vote Veto)**:
   If a candidate variant causes any previously passing test case to fail, it is immediately rejected regardless of overall score improvement. Existing quality baselines must never be compromised.

---

## 3. Compliance and Maintenance Rules

1. **Human Confirmation Gate**: Before applying an optimized skill to trunk assets, arbitration benchmark data must be presented and explicit user confirmation obtained;
2. **Version Traceability**: Superseded skill versions are automatically archived in the evolution ledger, supporting one-click rollback;
3. **Retirement Review**: Evolution tasks for skills with zero extractions and zero wins across 6 consecutive active months are automatically downgraded and flagged for retirement review.
