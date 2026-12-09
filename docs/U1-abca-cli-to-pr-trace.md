# U1 — Follow one background coding task (ABCA)

**Scenario:** A developer runs the CLI with something like *“fix the typo in the README of repo X”*. This note traces what happens until a pull request exists.

**Scope used:** `docs/`, `cdk/src/handlers/`, `agent/src/pipeline.py` (plus a few files those modules import for PR/clone/state).  
**Rule:** every claim cites a file + function/class. If it was not found in that scope, it says **NOT FOUND**.

**Simple picture (same idea as the task’s Figure 1):**

```
CLI / API  →  create task  →  orchestrator (admit → preflight → hydrate → start session)
         →  isolated agent runtime (clone → edit → test → open PR)
         →  orchestrator finalizes  →  human reviews the PR
```

---

## 1. Numbered stages: CLI → PR

| # | Stage | File | Function / class | What it does |
|---|--------|------|------------------|--------------|
| 1 | **Receive the task (API entry)** | `cdk/src/handlers/create-task.ts` | `handler` | Cognito-authenticated `POST /v1/tasks`. Extracts `userId`, parses body, reads `Idempotency-Key`, then calls `createTaskCore` with `channelSource: 'api'`. *(CLI itself lives under `cli/` — outside this U1 scope — but this is the API the CLI hits.)* |
| 2 | **Validate + cheap rejects (before heavy compute)** | `cdk/src/handlers/shared/create-task-core.ts` | `createTaskCore` | Resolves workflow; requires a well-formed `repo` for coding workflows; **rejects if repo is not onboarded** (`lookupRepo` → `REPO_NOT_ONBOARDED`); validates description, turns, budget, attachments; checks **idempotency**; runs **monthly budget admission** (`checkBudgetAdmission`); screens task text with Bedrock Guardrail (fail-closed). |
| 3 | **Persist task + start orchestrator** | `cdk/src/handlers/shared/create-task-core.ts` | `createTaskCore` | Writes the `TaskRecord` to DynamoDB (`PutCommand` on `TASK_TABLE_NAME`), writes a `task_created` event, then **async-invokes** the orchestrator Lambda (`ORCHESTRATOR_FUNCTION_ARN`) with `{ task_id }`. Initial status is usually `SUBMITTED`. |
| 4 | **Orchestrator: load task + blueprint** | `cdk/src/handlers/orchestrate-task.ts` | durable handler (`durableHandler`) steps `load-task`, `load-blueprint` | Loads the task via `loadTask`; loads per-repo Blueprint via `loadBlueprintConfig`. |
| 5 | **Admission (concurrency slot)** | `cdk/src/handlers/orchestrate-task.ts` + `cdk/src/handlers/shared/orchestrator.ts` | step `admission-control` → `admissionControl` / `queueTask` | Atomically increments the user’s `active_count` if under `MAX_CONCURRENT_TASKS_PER_USER`. If the cap is hit → **queue** (`QUEUED`), not fail. Slot is acquired **before** session compute. |
| 6 | **Pre-flight (still before agent compute)** | `cdk/src/handlers/orchestrate-task.ts` + `cdk/src/handlers/shared/preflight.ts` | step `pre-flight` → `runPreflightChecks` | Checks GitHub reachability / token permissions / repo access (and PR constraints when relevant). Failures call `failTask` and emit `preflight_failed` — **no agent session started**. |
| 7 | **Context hydration** | `cdk/src/handlers/orchestrate-task.ts` + `cdk/src/handlers/shared/orchestrator.ts` | step `hydrate-context` → `hydrateAndTransition` | Assembles the agent prompt (user text, issue/PR context, memory, attachments). Transitions toward `HYDRATING`. Docs: `docs/.../architecture/Orchestrator.md` “Step 3: Context hydration”; implementation entry is `hydrateAndTransition`. |
| 8 | **Start isolated session** | `cdk/src/handlers/orchestrate-task.ts` | step `start-session` → `resolveComputeStrategy` / `startSessionWithRetry` | Starts AgentCore / ECS / Lambda MicroVM per Blueprint. On success transitions `HYDRATING` → `RUNNING` and stores `session_id` / `compute_metadata`. |
| 9 | **Await agent completion** | `cdk/src/handlers/orchestrate-task.ts` + `cdk/src/handlers/shared/orchestrator.ts` | `await-agent-completion` / `pollTaskStatus` | Durable poll (default ~30s, up to `MAX_POLL_ATTEMPTS` = 1020 ≈ 8.5h). Watches task status, heartbeats, and backend liveness. |
| 10 | **Agent pipeline entry** | `agent/src/pipeline.py` | `run_task` (also `run_task_from_payload` / `main`) | Main agent entry. Builds `TaskConfig`, writes running/heartbeat via `task_state`, uses hydrated prompt from orchestrator when present. |
| 11 | **Clone repo + branch** | `agent/src/pipeline.py` → `agent/src/repo.py` | `run_task` calls `setup_repo` | Clones with `gh repo clone`, creates/checks out the platform branch, runs pre-agent setup (including baseline build notes). |
| 12 | **Agent edits code (LLM step)** | `agent/src/pipeline.py` | `_execute_agent_step` / runner path inside `run_task` | Agentic work: edit README typo, commit, etc., under turn/budget/Cedar constraints. |
| 13 | **Post-hooks: verify + open PR** | `agent/src/pipeline.py` + `agent/src/post_hooks.py` | `run_task` post-hooks → `ensure_committed`, `verify_build`, `verify_lint`, **`ensure_pr`** | Safety-net commit; run build/lint gates; **`ensure_pr`** creates or reuses the GitHub PR and returns `pr_url`. Milestone `pr_created` is written when a URL exists. |
| 14 | **Agent writes terminal state** | `agent/src/task_state.py` (called from pipeline) | `write_terminal` | Agent writes terminal fields (status, PR URL, cost, etc.) to the same task table the orchestrator reads. |
| 15 | **Orchestrator finalization** | `cdk/src/handlers/shared/orchestrator.ts` | `finalizeTask` → `finalizeTaskOutcome` | Infers outcome from agent result + DynamoDB + GitHub signals; sets terminal status (`COMPLETED` / `FAILED` / …); **releases concurrency**; emits events. Docs decision matrix: `Orchestrator.md` “Step 6: Finalization”. |
| 16 | **Human review** | *(platform stops at PR)* | — | A person merges or revises on GitHub. Later PR-outcome sweep is separate (`sweep-pr-outcomes.ts`) and is **after** “PR exists”. |

**High-level blueprint (docs):** Admission → Context hydration → Pre-flight → Agent execution → Finalization — `docs/src/content/docs/architecture/Architecture.md` (“How a task runs”).  
**Note:** the **implemented** durable order in code is Admission → **Pre-flight → Hydrate** → Start → Await → Finalize (`orchestrate-task.ts` + `Orchestrator.md` “Blueprint execution”).

---

## 2. Limits table

| Limit | Where enforced (file + symbol) | What happens when exceeded |
|--------|---------------------------------|----------------------------|
| **Repo must be onboarded** | `create-task-core.ts` → `createTaskCore` (`lookupRepo`) | HTTP **422** `REPO_NOT_ONBOARDED` — task never created. |
| **Monthly user/team budget (hard stop)** | `create-task-core.ts` → `createTaskCore`; `budgets.ts` → `checkBudgetAdmission` | HTTP **429** `BUDGET_EXCEEDED` — new tasks blocked until next UTC month (when hard-stop + utilization ≥ exceeded threshold). |
| **Per-task `$` budget (`max_budget_usd`)** | Validated at submit in `create-task-core.ts` (`validateMaxBudgetUsd`); passed into agent; agent SDK options in `agent/src/runner.py` (`max_budget_usd=...`) | Agent session stops when budget reached; orchestrator finalizes from whatever was produced (`Orchestrator.md` “Running \| Agent hits turn or budget limit”). |
| **Max turns** | Validated in `create-task-core.ts` (`validateMaxTurns`); enforced in agent via `runner.py` (`max_turns=...`) | Agent stops after N model turns (platform/repo/task override). Default discussed in docs as 100 (range 1–500). |
| **Per-user concurrency** | `orchestrator.ts` → `admissionControl` (`USER_CONCURRENCY_TABLE_NAME`, `MAX_CONCURRENT_TASKS_PER_USER`, code default **`3`** if env unset) | Task goes **`QUEUED`** via `queueTask`; pickup Lambda later re-invokes orchestrator. Docs also say default 10 — **code default is 3 via env fallback**. |
| **Queue age backstop** | Documented in `Orchestrator.md` (`QUEUE_MAX_AGE_SECONDS`, default 24h); stranded/queue reconciler handlers exist (`reconcile-admission-queue.ts`, `reconcile-stranded-tasks.ts`) | Queued too long → **FAILED** (docs). Exact constant wiring: see those handlers if you need line-level proof beyond the design doc. |
| **Submit rate limit “10 tasks/hour per user”** | Mentioned in `Orchestrator.md` admission list | **NOT FOUND** as an implementation inside `create-task-core.ts` / `admissionControl` in this scope. Do **not** claim it from code alone. Related: WAF edge rate limit is documented in `architecture/Security.md` (API Gateway), not as a per-user DynamoDB counter in these handlers. |
| **System-wide concurrency counter** | Mentioned in `Orchestrator.md` (“System concurrency”) | **NOT FOUND** as `SystemConcurrency` (or similar) under `cdk/src/handlers/` in this scope. User concurrency **is** implemented. |
| **Content / guardrail policy** | `create-task-core.ts` (task description screening); hydration path for GitHub content (`Orchestrator.md` + `hydrateAndTransition`) | Blocked / fail-closed → task rejected or **FAILED**; unscreened content must not reach the agent. |
| **Cedar policy (hard deny / HITL soft deny)** | Policies mirrored in `cdk/src/handlers/shared/builtin-policies.ts`; passed into agent as `cedar_policies` in `pipeline.py` `run_task` | Hard deny blocks tool use; soft deny can pause task in `AWAITING_APPROVAL` (state machine in `Orchestrator.md`). |
| **Approval-gate cap** | Captured on task in `createTaskCore` (`approval_gate_cap`); docs in Cedar HITL | Too many gates → force-terminated / deny path (see Cedar docs). |
| **Session duration / poll safety net** | `orchestrate-task.ts` (`MAX_POLL_ATTEMPTS = 1020`); `Orchestrator.md` timeouts | Still `RUNNING` after window → **`TIMED_OUT`**. Substrate caps (~8h) also apply per compute backend. |
| **Isolation (sandbox / network)** | Described in `docs/.../architecture/Compute.md` and `Architecture.md`; session started via `resolveComputeStrategy` in `orchestrate-task.ts` | Each task gets its **own** compute session; VPC + DNS Firewall / egress allowlist constrain outbound access. Not a single “if exceeded” counter — it is the runtime boundary. |

---

## 3. Two short paragraphs (required)

### (a) Where task state is stored

The **source of truth** for a task is the DynamoDB **Tasks** table (`TASK_TABLE_NAME`), keyed by `task_id`. Create path writes the first `TaskRecord` in `createTaskCore`; the orchestrator loads/updates it with `loadTask` / `transitionTask` in `orchestrator.ts`; the agent also updates running/terminal fields via `task_state.write_running` / `write_terminal` in `agent/src/task_state.py`. An append-only **TaskEvents** table (`TASK_EVENTS_TABLE_NAME`) stores audit events (`emitTaskEvent`, `task_created`, milestones like `pr_created`). **UserConcurrency** (`USER_CONCURRENCY_TABLE_NAME`) stores only `active_count` per user for admission. Details: `Orchestrator.md` “Data model”.

### (b) What happens if the runtime crashes halfway

The orchestrator is a **Lambda Durable Function** (`orchestrate-task.ts` + `@aws/durable-execution-sdk-js`): if the *orchestrator* process dies, it **replays from the last checkpoint** (`Orchestrator.md` “Recovery mechanisms”). If the *agent* crashes mid-run, heartbeats / backend liveness go stale; `pollTaskStatus` / finalization treat the session as lost, move the task toward **FAILED** (or finalize from partial GitHub evidence — branch/PR/commits), and **release concurrency**. A task that never attached a pipeline (orchestrator crashed before invoke, or agent died before first heartbeat) can be failed by `reconcile-stranded-tasks.ts`. Partial GitHub work (branch/commits/PR) is left for the human to inspect; the platform’s job is to still drive the task to a **terminal** status rather than leave it stuck in `RUNNING`.

---

## Quick “before any expensive compute” checklist

Checked **before** starting the agent session:

1. Auth (`create-task.ts` `handler`)
2. Validation + onboarded repo (`createTaskCore`)
3. Idempotency replay (`createTaskCore`)
4. Monthly hard-stop budget (`checkBudgetAdmission`)
5. Guardrail on task description (`createTaskCore`)
6. Concurrency slot (`admissionControl`) — or queue
7. Pre-flight GitHub checks (`runPreflightChecks`)

Only then: hydrate → start isolated session → agent clones/edits/tests → `ensure_pr` → finalize.

---

## Honest NOT FOUND / caveats (good for the take-home)

- **CLI command wiring** (`bgagent submit` implementation): not traced under the requested folders; API entry is `create-task.ts`.
- **“10 tasks/hour” submit rate limit:** in design prose (`Orchestrator.md`), **not found** in `create-task-core` / `admissionControl` code in this pass.
- **System concurrency table:** described in docs, **not found** as code under `cdk/src/handlers/`.
- **Concurrency default:** docs often say **10**; `orchestrator.ts` env fallback is **`3`**. Prefer citing the code + env name.

---

## Suggested email-ready short answer (Update 1 / U1)

You can shrink the tables above into ~1 page: stages 1–16 with file names, the limits table, and the two paragraphs. Keep the NOT FOUND lines — they show you read the code instead of copying the README.
