---
name: python-quality-gates
description: Python quality gates — manual trigger, 4 deterministic gates: linting (ruff), type checking (mypy/pyright), security audit, test coverage; venv probes, tool diagnostics, backfill order; for "is this covered by types and tests / which functions need tests / over threshold".
---

# python-quality-gates — Python Quality Gates (Manual Trigger)

Python engineering code quality diagnostic gates, aligned with ub-mode's three-stage discipline:

| ub-mode gate | Tooling | Dimension | Criterion |
|---|---|---|---|
| Linter (Make it Work) | **ruff check** / **flake8** | Modern fast code linting and anti-pattern screening | Zero error exit |
| Type Safe (Then Make it Right) | **mypy** / **pyright** | Strong type annotations, function signatures | Zero type errors |
| Security & Dup (Then Make it Right) | **bandit** / **radon** | Common vulnerability scan & complexity analysis | No high-risk warnings |
| Tester (Follow Practice) | **pytest** (`--cov`) | Test execution & branch coverage collection | All green with target coverage |

Below `qg` refers to `node .agents/skills/python-quality-gates/scripts/quality-gates.mjs`.

## Trigger / Do not trigger

- **Trigger**: "Python quality inventory / does this change have type and test coverage / which functions need tests first / is complexity or security over threshold"; changes touching models, service interfaces, or common utilities; verifying test effectiveness.
- **Do not trigger**: pure documentation or static changes; only wanting to run tests quickly (just `pytest`).
- **Does not replace** `verify` gate: this skill is a **manually triggered** deep diagnostic tool; it does not block normal commits.

## 0. Prerequisite Probing

```bash
qg doctor
```

Probes Python interpreter (including virtual environment detection), Ruff, Mypy, Bandit, and Pytest status.

## 1. Core Gates

```bash
qg lint                        # run ruff check (or flake8)
qg typecheck                   # run mypy (or pyright)
qg sec                         # run bandit security audit
qg cov                         # run pytest --cov
qg all                         # run: lint -> typecheck -> sec -> cov
```

Exit Codes:
- `0`: All gates passed;
- `1`: Gate failure (type error, lint error, coverage shortfall);
- `2`: Usage / environment / configuration failure.

Artifacts are placed in `.agents/tmp/quality-gates/python/`.
