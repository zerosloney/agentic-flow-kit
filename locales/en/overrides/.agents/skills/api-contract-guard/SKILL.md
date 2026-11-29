---
name: api-contract-guard
description: API contract and non-breaking evolution guard — for public APIs, function signatures, DTOs, and protocol changes (STOP line #2 / L2 shared contracts); guides breaking change classification, Expand/Contract phased transition, deprecation, and backward compatibility.
---

# api-contract-guard — API Contract and Non-Breaking Evolution Guard

## Trigger and Role

- **Trigger**:
  - Changes touching public APIs, routing endpoints (HTTP/REST), public function signatures, RPC/gRPC/Proto definitions, or cross-module DTO/VO shapes.
  - Hits root `AGENTS.md` STOP line #2 (modifying public APIs, function signatures, or interface contracts).
  - Hits `new-task.md` §1 L2 shared contracts and existing endpoint semantic changes.
  - Queries like "will this API break downstream clients / can we rename this field / how to deprecate an existing parameter safely".
- **Do NOT Trigger**:
  - Refactoring private internal functions or private module helpers not exposed externally.
  - Adding non-shared, strictly local variables or internal types.

## 1. Breaking vs Non-Breaking Classification

| Category | Breaking (Must STOP and confirm with user; requires migration) | Non-Breaking (Backward-compatible evolution) |
|---|---|---|
| **Endpoints/Methods** | Removing existing routes, renaming endpoints, changing public method names | Adding new routes/endpoints, adding independent method overloads |
| **Inputs/Requests** | Renaming/removing required params, turning optional params into required, adding required params **without defaults**, narrowing param types | Adding optional params with safe defaults, widening accepted types |
| **Outputs/Responses** | Removing response fields, renaming fields, altering field data types, mutating root envelope (object to array) | Adding optional fields (clients should practice tolerant reading) |
| **Enums/States** | Removing enum values, renumbering integer enum values, passing unhandled new variants to strict legacy clients | Adding enum values when consumers handle default/unknown branches safely |
| **Protocols/Status** | Changing success status codes (e.g. 200 to 204), mutating error payload envelope format | Adding new granular business error codes while preserving top-level error format |

## 2. Core Evolution Pattern: Expand / Contract

For published public contracts, **in-place breaking changes are forbidden**. Always follow the three-phase cycle:

```
[Phase 1: Expand] ──────────> [Phase 2: Migrate] ──────────> [Phase 3: Contract]
Add new field/API + dual-read/write    Migrate downstream consumers       Retire old field after traffic is zero
```

1. **Phase 1: Expand**
   - Add target structure (new field name / versioned endpoint).
   - Retain existing fields/endpoints, marking old symbols with `@deprecated` (specifying target removal version and replacement).
   - Tolerant reading on backend: read new field first, fallback to old field if absent; return both old and new in responses (dual-write).
2. **Phase 2: Migrate**
   - Update client and consumer codebases to consume the new field/endpoint.
   - Inspect telemetry/logs to ensure legacy invocation volume reaches 0.
3. **Phase 3: Contract**
   - Clean up deprecated fields and legacy routes only during designated major version cutovers after verified zero traffic.

## 3. Five Contract Design Checkpoints

1. **Tolerant Reader**: Are deserializers configured to ignore unknown fields (e.g. Jackson `FAIL_ON_UNKNOWN_PROPERTIES=false`, Pydantic `extra='ignore'`)?
2. **Default Completeness**: When legacy callers omit newly introduced parameters, do deterministic safe fallback defaults exist?
3. **Naming Consistency**: Does serialization casing (camelCase / snake_case / PascalCase) match existing project authority without drift?
4. **Error Envelope Symmetry**: Do error responses conform to established error envelop envelopes (e.g. `{ code, message, details }`)?
5. **Idempotency & Retry Safety**: Does changing endpoint semantics preserve idempotency keys and multi-phase commit safety?

## 4. Stage Integration

- **Design Stage**: In spec "Constraints Mapping", explicitly declare whether the change is Breaking or Non-Breaking. If Breaking, provide an Expand/Contract transition plan and trigger the user confirmation gate.
- **Build Stage**: Write contract compatibility tests (new client to old server / old client to new server) before removing deprecated symbols.
- **Review Stage**: Check git diffs to ensure no public symbols were modified or dropped unexpectedly.
