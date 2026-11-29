---
name: ts-quality-gates
description: TypeScript quality gates — manual trigger, 4 deterministic gates: type check (tsc), linting (eslint/biome), duplicate code (jscpd), test coverage; tool probes, report diagnostics, backfill order; for "is this covered by types and tests / which modules need tests / over threshold".
---

# ts-quality-gates — TypeScript Quality Gates (Manual Trigger)

TypeScript / JavaScript engineering code quality diagnostic gates, aligned with ub-mode's three-stage discipline:

| ub-mode gate | Tooling | Dimension | Criterion |
|---|---|---|---|
| Type Safe (Make it Work) | **tsc** (`--noEmit`) / **vue-tsc** | Strong type contracts, narrowing, no implicit any | Zero compilation errors |
| Linter (Then Make it Right) | **eslint** / **biome** / **oxlint** | Code style, anti-patterns, defect prevention | Zero error exit |
| Dryer (Then Make it Right) | **jscpd** | Structural duplication, code smells | Below token / duplication threshold |
| Tester (Follow Practice) | **vitest** / **jest** / **node --test** | Unit tests and line/branch coverage | All green with target coverage |

Below `qg` refers to `node .agents/skills/ts-quality-gates/scripts/quality-gates.mjs`.

## Trigger / Do not trigger

- **Trigger**: "TS/JS quality inventory / does this change have type and test coverage / which modules need tests first / is complexity or duplication over threshold"; changes touching public modules, complex types, or core business logic; verifying test effectiveness after backfilling tests.
- **Do not trigger**: pure documentation or static asset changes; only wanting to run tests quickly (just `npm test` or `npx vitest`).
- **Does not replace** `verify` gate: this skill is a **manually triggered** deep diagnostic tool; it does not block normal commits.

## 0. Prerequisite Probing

```bash
qg doctor
```

Prints the status of Node.js, package manager, TypeScript (tsc), linter, and test runners.

## 1. Core Gates

```bash
qg typecheck                   # run tsc --noEmit to verify global types
qg lint                        # run linter (eslint / biome)
qg dup [--threshold 10]        # run duplicate code detection (jscpd)
qg cov                         # run unit tests collecting coverage
qg all                         # run: typecheck -> lint -> dup -> cov
```

Exit Codes:
- `0`: All gates passed;
- `1`: Gate failure (type error, lint error, coverage shortfall);
- `2`: Usage / configuration / environment failure (never treated as pass).

Artifacts are placed in `.agents/tmp/quality-gates/ts/`.
