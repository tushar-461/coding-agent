# E1 — Run agents one after another, with dependencies

**Goal:** Task B can wait for Task A, then start from A’s branch — for **any** tasks, not only Linear/Jira sub-issues.

**Scope:** Design against `sample-autonomous-cloud-coding-agents` (ABCA). **This take-home repo keeps the sample clean** — the proposed code lives under [`../implementation/e1/`](../implementation/e1/), not as edits inside the sample checkout.

No second scheduler was invented; the design reuses ABCA’s existing orchestration engine.

---

## API sketch (what callers send)

```http
POST /v1/orchestrations
Authorization: Bearer <Cognito JWT>
Idempotency-Key: status-column-chain   # optional if body has orchestration_key
Content-Type: application/json

{
  "repo": "acme/app",
  "orchestration_key": "status-column-chain",
  "title": "Status column feature",
  "default_branch": "main",
  "nodes": [
    {
      "id": "add-status-col",
      "task_description": "Add a new database column called status."
    },
    {
      "id": "status-api",
      "depends_on": ["add-status-col"],
      "task_description": "Create an API endpoint that uses the new status column."
    }
  ]
}
```

**Success (201 new / 200 replay):**

```json
{
  "data": {
    "orchestration_id": "orch_…",
    "repo": "acme/app",
    "already_existed": false,
    "released_root_count": 1,
    "nodes": [
      {
        "id": "add-status-col",
        "depends_on": [],
        "child_status": "released",
        "child_task_id": "…",
        "child_branch_name": "…"
      },
      {
        "id": "status-api",
        "depends_on": ["add-status-col"],
        "child_status": "blocked"
      }
    ]
  }
}
```

Then the existing reconciler (TaskTable stream) starts `status-api` only after `add-status-col` is **COMPLETED** and `build_passed !== false`, stacking on A’s branch.

---

## Simple picture

```
POST /v1/orchestrations
        ↓
validate body (nodes, ids, key)
        ↓
declarativeGraphSource(nodes)   ← already existed for CLI/API graphs
        ↓
discoverOrchestration            ← validateDag + seed OrchestrationTable
        ↓
releaseReadyChildren             ← start roots only (same as Linear)
        ↓
agent runs root task → PR
        ↓
TaskTable stream → orchestration-reconciler
        ↓
release dependent with base_branch = predecessor branch
```

---

## Decisions we made (and why)

### 1. Reuse OrchestrationTable — do not put deps only on TaskRecord

**Decision:** Keep dependency edges and blocked/ready state on **OrchestrationTable**.

**Why:** That table already stores `depends_on`, `child_status`, `child_task_id`, and `child_branch_name`. Linear/Jira already use it. A minute cron scanning TaskTable was rejected (scale + double-start risk). The stream reconciler already unblocks children safely.

### 2. Completion = agent COMPLETED + build OK (not “PR merged”)

**Decision:** A predecessor is “done” when its task is `COMPLETED` and `build_passed !== false` (existing `isSuccess` rule).

**Why:** E1 needs B to start from **A’s branch**. Waiting for merge into `main` would change the base and delay stacks. Merge can be a later optional policy; it is not the default.

### 3. New public API instead of reading tickets

**Decision:** Add `POST /v1/orchestrations` with a declarative `nodes` + `depends_on` body.

**Why:** Ticket-only deps fail the assignment (“any task”). The codebase already had `declarativeGraphSource` for this seam; we wired an authenticated HTTP entry to it.

### 4. Idempotency via `orchestration_key` (+ optional header)

**Decision:** Require `orchestration_key` in the body or `Idempotency-Key` header. Parent ref = `api:{userId}:{key}` → hashed `orchestration_id`.

**Why:** Same key from the same user replays safely (`already_existed`). Including `userId` avoids two users sharing one graph if they pick the same key.

### 5. No new TaskTable `BLOCKED` status

**Decision:** Dependents stay on OrchestrationTable as `blocked` until release creates a normal task.

**Why:** Matches today’s Linear path. Blocked work must not take concurrency slots.

### 6. Cycles rejected at seed; duplicates prevented by release claim

**Decision:** `validateDag` rejects cycles/dangling/dupes before write. Release uses flip-then-create (`ready|blocked` → `releasing`).

**Why:** Fail closed on bad graphs. Atomic claim stops two Lambdas from starting the same child twice.

### 7. Failures skip dependents

**Decision:** Keep existing reconcile behavior: failed/cancelled predecessor → transitive `skipped`.

**Why:** Do not auto-start B on broken A. Humans can recover with the existing retry paths later.

### 8. Child workflow stays `coding/new-task-v1`

**Decision:** Do not invent a new release workflow; `releaseChild` already pins the coding workflow.

**Why:** Needed for stacked base / predecessor merge. Changing that would break diamond stacks.

---

## What would change in ABCA (kept as a pack here)

Implementation pack: [`../implementation/e1/`](../implementation/e1/) (see its README for apply paths).

| In this repo | Would map to in ABCA | Change |
|--------------|----------------------|--------|
| `implementation/e1/patches/types.ts.patch` | `cdk/src/handlers/shared/types.ts` | Request/response types |
| `implementation/e1/new/create-orchestration-core.ts` | `cdk/src/handlers/shared/create-orchestration-core.ts` | **New** — validate, seed, release roots |
| `implementation/e1/new/create-orchestration.ts` | `cdk/src/handlers/create-orchestration.ts` | **New** — Cognito HTTP handler |
| `implementation/e1/patches/task-api.ts.patch` | `cdk/src/constructs/task-api.ts` | `POST /orchestrations` + Lambda + IAM |
| `implementation/e1/patches/agent.ts.patch` | `cdk/src/stacks/agent.ts` | Pass `orchestrationTable` into TaskApi |
| `implementation/e1/tests/create-orchestration-core.test.ts` | `cdk/test/handlers/shared/…` | **New** unit tests |
| `implementation/e1/tests/create-orchestration.test.ts` | `cdk/test/handlers/…` | **New** handler tests |

**Existing ABCA pieces reused (not rewritten):**  
`orchestration-dag.ts`, `orchestration-discovery.ts`, `orchestration-graph-source.ts` (`declarativeGraphSource`), `orchestration-store.ts`, `orchestration-release.ts`, `orchestration-reconciler.ts`, `orchestration-base-branch.ts`, `createTaskCore`.

---

## Steps taken while implementing

1. Read the existing Linear/Jira orchestration path and confirmed E1 should generalize it, not replace it.
2. Confirmed `declarativeGraphSource` was already documented as the CLI/API seam.
3. Chose API shape: one POST with a node list (simple for the assignment).
4. Implemented pure validation first (easy to test without AWS).
5. Implemented core: discover → load → `releaseReadyChildren` → return node statuses.
6. Wired Cognito route + IAM mirroring create-task (repo gate, guardrail, orchestrator invoke).
7. Added unit/handler tests for happy path, cycles, bad repo, auth.
8. Ran existing orchestration tests as baseline, then new + related tests after the change.

---

## Tests executed

### Before / after (same machine)

Portable Node `v22.16.0` under `coding-assignment/.tools/` was used (system `npm` was not on PATH).

**Baseline (existing orchestration unit tests, before relying on new files):**

```bash
npx jest --ci --testPathPatterns="orchestration-(dag|graph-source|discovery|reconcile|base-branch|release)" --no-coverage
```

Result: **7 handler/shared suites passed** (dag, graph-source, discovery, reconcile, base-branch, release, reconciler handler). One **construct** synth suite failed only because a temporary `package-lock.json` conflicted with `yarn.lock` during local install — unrelated to E1 logic; lock file was removed.

**After the change (new + orchestration shared tests):**

```bash
npx jest --ci --testPathPatterns="create-orchestration|orchestration-(dag|graph-source|discovery|reconcile|base-branch|release)|handlers/shared/orchestration" --testPathIgnorePatterns="constructs/" --no-coverage
```

Result: **19 suites passed, 577 tests passed**, including:

| Suite | Role |
|-------|------|
| `create-orchestration-core.test.ts` | New — validation, cycle reject, onboard gate, A→B release |
| `create-orchestration.test.ts` | New — auth / JSON / core delegation |
| Existing `orchestration-*.test.ts` | Regression — DAG, declarative source, release, reconcile, stacking |

**New coverage detail:**

| Test focus | What it checks |
|------------|----------------|
| Valid A→B body | Validation accepts linear deps |
| Header idempotency key | Key can come from `Idempotency-Key` |
| Bad node id / empty nodes / bad repo | Validation failures |
| Tenant parent refs | Different users → different orchestration ids |
| Core happy path | Root released once; dependent stays `blocked` |
| Cycle graph | 400, **no** DynamoDB writes |
| Repo not onboarded | 422 |
| HTTP handler auth / JSON / delegate | 401 / 400 / calls core with user + key |

---

## Failure modes (what can go wrong)

| Situation | Behavior |
|-----------|----------|
| Cycle or dangling `depends_on` | Request rejected; nothing seeded |
| A fails or is cancelled | B marked `skipped` (does not start) |
| Two callers release the same ready child | One wins `releasing` claim; other no-ops |
| Same `orchestration_key` replayed | 200 + `already_existed: true`; roots still only release if still `ready` |
| Agent crash mid-run | Task ends `FAILED`/`TIMED_OUT` → dependents skipped |
| Wide fan-out | Concurrency budget throttles root release; leftovers stay `ready` for later |

---

## What is still out of scope (honest)

- CLI `bgagent` command wrapper (API is enough for the engine path).
- Merge-gated completion policy.
- Per-node `workflow_ref` override at release time (release still pins coding workflow).
- `GET /v1/orchestrations/{id}` status endpoint (response of POST + task APIs are enough for v1).
