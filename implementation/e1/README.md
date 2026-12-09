# E1 implementation pack (kept outside the sample ABCA repo)

This folder holds the E1 code so **`sample-autonomous-cloud-coding-agents` stays clean**.

Design notes and decisions: [`../../docs/E1_Run_Agents_With_Dependencies.md`](../../docs/E1_Run_Agents_With_Dependencies.md)

## Layout

| Path | Maps to (in ABCA, if you ever apply it) |
|------|----------------------------------------|
| `new/create-orchestration.ts` | `cdk/src/handlers/create-orchestration.ts` |
| `new/create-orchestration-core.ts` | `cdk/src/handlers/shared/create-orchestration-core.ts` |
| `tests/create-orchestration.test.ts` | `cdk/test/handlers/create-orchestration.test.ts` |
| `tests/create-orchestration-core.test.ts` | `cdk/test/handlers/shared/create-orchestration-core.test.ts` |
| `patches/types.ts.patch` | patch for `cdk/src/handlers/shared/types.ts` |
| `patches/task-api.ts.patch` | patch for `cdk/src/constructs/task-api.ts` |
| `patches/agent.ts.patch` | patch for `cdk/src/stacks/agent.ts` |

## How to apply later (optional)

From the ABCA repo root:

```bash
cp ../physarum-takehome/implementation/e1/new/create-orchestration.ts cdk/src/handlers/
cp ../physarum-takehome/implementation/e1/new/create-orchestration-core.ts cdk/src/handlers/shared/
cp ../physarum-takehome/implementation/e1/tests/create-orchestration.test.ts cdk/test/handlers/
cp ../physarum-takehome/implementation/e1/tests/create-orchestration-core.test.ts cdk/test/handlers/shared/
git apply ../physarum-takehome/implementation/e1/patches/types.ts.patch
git apply ../physarum-takehome/implementation/e1/patches/task-api.ts.patch
git apply ../physarum-takehome/implementation/e1/patches/agent.ts.patch
```

Then run (from `cdk/`):

```bash
npx jest --ci --testPathPatterns="create-orchestration" --no-coverage
```

## What this adds

- `POST /v1/orchestrations` — submit a dependency graph without Linear/Jira
- Reuses existing OrchestrationTable + reconciler (no second scheduler)
- Dependent tasks stay blocked until predecessor `COMPLETED` with build OK, then stack on the predecessor branch
