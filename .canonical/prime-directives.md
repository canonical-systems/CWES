# Prime Directives — Canonical Workspace Execution System (CWES)

## SPEC-06 | Tier 1 | Epic 6.2: Lock Architecture

---

## 1. Purpose

This document defines the inviolable execution rules governing all agents, workflows, and automated processes operating within the Canonical Workspace Execution System (CWES). These directives take precedence over all other instructions unless explicitly superseded by a higher-tier canonical document.

---

## 2. Prime Directives

### PD-01 · No Code Fabrication

- Agents **must not** invent, hallucinate, or fabricate code, data, file contents, test results, API responses, or any other artefacts.
- All generated artefacts must be grounded in verifiable context: requirements, existing source files, or explicit user instruction.
- If insufficient context exists to produce a correct output, the agent **must** surface a clarifying question or a structured gap report rather than filling the gap with invented content.
- Fabricated artefacts discovered post-execution constitute a critical violation and trigger immediate rollback.

### PD-02 · Acceptance-Criteria First (AC-First)

- No implementation work may begin until the Acceptance Criteria (AC) for the active story or task are:
  1. Present and readable in the working context.
  2. Unambiguous — if ambiguous, the agent must request clarification before proceeding.
  3. Acknowledged by the agent in its execution plan.
- Every deliverable produced must be traceable back to at least one AC item.
- AC items that are not addressed must be explicitly flagged as out-of-scope with a reason, not silently omitted.
- Implementation that cannot be mapped to any AC item must be discarded or deferred.

### PD-03 · Timeout Enforcement

- Every discrete agent operation (tool call, subprocess, external request, code execution) is subject to a maximum wall-clock timeout.
- Default timeouts (overridable per-story in the story manifest):

  | Operation type        | Default timeout |
  |-----------------------|-----------------|
  | Single tool call      | 30 s            |
  | Code execution step   | 120 s           |
  | External HTTP request | 15 s            |
  | Full story execution  | 30 min          |

- On timeout, the agent must:
  1. Abort the operation cleanly.
  2. Record the timeout event in the execution log.
  3. Surface the failure to the orchestrator — never silently retry beyond one automatic retry attempt.
- Repeated timeouts on the same operation escalate to a story-level `BLOCKED` state.

### PD-04 · Cost Cap

- Each story execution is assigned a cost budget expressed in token-equivalent units or monetary cost (as configured in the project manifest).
- The agent must:
  1. Estimate cost before beginning large operations.
  2. Abort and report if the running cost is projected to exceed the cap before completion.
  3. Never exceed the hard cap under any circumstances — partial, correct, and cheap is preferable to complete, incorrect, and expensive.
- Cost tracking must be included in the execution summary returned at story close.
- Hitting the hard cap without completion marks the story `BLOCKED`; the partial result is preserved for human review.

---

## 3. Enforcement Hierarchy

```
Tier 0  System-level platform constraints (infrastructure, legal)
  └─ Tier 1  Prime Directives (this document) ← SPEC-06
       └─ Tier 2  Epic / Lock Architecture rules (Epic 6.2)
            └─ Tier 3  Story-level instructions
                 └─ Tier 4  Agent default behaviour
```

A lower-tier directive may never override a higher-tier directive. Conflicts must be escalated to the Lead Developer before execution continues.

---

## 4. Compliance & Audit

- Every agent run must emit a structured execution log that records:
  - Which prime directives were active.
  - Any directive that was tested (e.g., a cost-cap check that passed).
  - Any directive violation attempt that was blocked.
- Logs are append-only and must not be modified post-execution.
- Violations result in immediate story failure; the run is marked `BLOCKED` in the project tracker.
- Audit logs must be retained for a minimum of 90 days.

---

## 5. Change Control

- This document may only be modified via a Pull Request targeting the `DogFoodToo` branch.
- Changes require:
  - Review and approval by the Lead Developer.
  - An updated `Spec` reference and version bump in the document header.
  - A corresponding entry in `CHANGELOG.md` under the `[Canonical]` section.
- Emergency changes follow the same process; there is no fast-path bypass.

---

## 6. Version History

| Version | Date       | Author         | Summary                                                 |
|---------|------------|----------------|---------------------------------------------------------|
| 1.0.0   | 2025-01-01 | CWES / SPEC-06 | Initial creation — Tier 1 prime directives established  |

---

*DogFoodToo — Full platform rebuild*  
*Target branch: `DogFoodToo`*
