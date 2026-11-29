---
description: "Pipeline full-lifecycle timeline trace tracking, self-contained offline replay package export, and time-travel state projection"
stage: trace
triggers:
  - "timeline"
  - "timeline trace"
  - "export replay"
  - "time travel"
approval_required: false
next: .agents/commands/pipeline-run.md
---

# timeline · Pipeline Timeline Trace and Forensic Replay

Driven by the `timeline-trace.mjs` module, this command provides exact chronological event stream auditing, time-travel state projection, and self-contained offline HTML replay package generation across the complete pipeline execution lifecycle.

---

## 1. Core Operating Commands

### 1.1 Query Timeline Event Stream
```bash
# Query timeline events for current or specific run
flow-kit run timeline-trace.mjs list [--run <runId>] [--type <type>] [--limit 50]
```

### 1.2 Export Self-Contained Offline HTML Replay Package
```bash
# Export a standalone single-page HTML replay package (zero-dependency, native offline rendering)
flow-kit run timeline-trace.mjs export-html --run <runId> [--out .agents/timeline/replays/<runId>.html]
```
The exported replay package contains:
- Global stage latency and transition waterfall;
- Gate pass and interception chronological stream;
- Human confirmation and delegation evidence chain;
- Keyframes comparison and interactive time-travel slider.

### 1.3 Time-Travel Keyframe Projection and Replay
```bash
# Project and replay state at a specific step or keyframe
flow-kit run timeline-trace.mjs replay --run <runId> --step <stepIndex>
```

---

## 2. Standardized Event Stream Schema

Timeline events are appended to `.agents/timeline/<runId>.jsonl` with standardized schema fields:
- `timestamp`: ISO-8601 UTC millisecond timestamp;
- `runId`: Globally unique pipeline run ID;
- `stage`: Stage enum (`triage` / `intent-draft` / `spec-draft` / `plan-draft` / `implement` / `verify` / `done`);
- `type`: Event type (`stage-enter` / `stage-exit` / `gate-start` / `gate-pass` / `gate-fail` / `confirm` / `mutation` / `halt`);
- `actor`: Executing actor (`pipeline-driver` / `agent` / `user`);
- `summary`: Concise factual description;
- `metadata`: Detailed context payload (arguments, exit code, durationMs, touched files).

---

## 3. Forensic Audit and Compliance Rules

1. **Immutability**: Event streams are append-only; manual tampering or rewriting of historical events is strictly prohibited;
2. **Incident Closed-Loop**: When severe gate failures or rollbacks occur, an exported replay package must be attached to the incident record;
3. **Retention Policy**: Replay packages are stored locally and cleaned during task archiving, while trunk keyframes are permanently retained.
