# U3 — Put the Two Together

**Question:** One company runs background coding agents (ABCA) and chat agents (sample-agentic-platform). What should they share, what stays separate, and what are the risks?

**Sources used:** Figure 1 / Figure 2 in the take-home brief; ABCA `docs/.../architecture/` (Architecture, Orchestrator, Memory, Security, Cost attribution) and ADR-019 (Tool Gateway); sample-agentic-platform at pinned commit `d94cc2fe` (`AGENTS.md`, `src/agentic_platform/AGENTS.md`, gateway clients under `core/client/`, services under `service/`, `agent/agentic_chat/`).

**Rule of this note:** Prefer components that already exist in those repos. Anything new is marked **(proposed)**.

---

## 1. Introduction and objective

ABCA and the agentic platform solve different jobs:

| | Background coding agent (ABCA) | Chat agent (agentic platform) |
|---|---|---|
| **Job** | Unattended: clone → edit → test → open a PR | Interactive: answer a user, call tools, stream a reply |
| **Runtime** | Isolated session (AgentCore / ECS / Lambda MicroVM) | FastAPI agent server (`/invocations`, JWT) |
| **State** | Task record + events (DynamoDB); memory of past *runs* | Session / conversation history via Memory gateway |
| **Success** | A reviewable PR with test signals | A correct, timely answer |

What they both need is boring infrastructure: reach models safely, remember context, search knowledge, call tools, authenticate callers, and track cost. Today each stack largely owns that itself. The objective of U3 is a combined shape where **shared gateways** own the common plane, and each agent type keeps the logic that makes it *coding* or *chat*.

---

## 2. Combined architecture diagram

![Combined Coding + Chat Agent Architecture](images/u3-combined-architecture.jpg)

*Blue = coding-only · Green = shared gateways · Orange = chat-only. Both agent types call the same gateways; they do not talk to models or data stores directly.*

**Read left → center → right → bottom:**

| Side | What happens |
|---|---|
| **Left (coding)** | Task sources → Orchestrator (+ policies/budgets) → Isolated runtime → Pull request → Human review |
| **Center (shared)** | Auth (JWT) → LLM / Memory / Retrieval / Tool gateways → Cost & logging |
| **Right (chat)** | Client → Agent server (`/invocations`, JWT) → Agent logic & prompts |
| **Bottom (backends)** | Language models · Session store · Repo memory · Knowledge base · MCP tool servers |

Both the **isolated runtime** (coding) and **agent logic** (chat) connect sideways into the shared gateways. Gateways then reach the backends.

**How both agents talk to shared gateways**

- Chat agents already do this in the agentic platform: the FastAPI server is thin; business logic sits in the controller; the agent calls `LLMGatewayClient` / `MemoryGatewayClient` / `RetrievalGatewayClient` (and MCP tool servers). Agents are not given cloud credentials for models or databases — gateways hold IRSA / secrets (`AGENTS.md`: “Never call AWS services directly from agents”).
- Coding agents would call the **same gateway contracts** from inside the isolated runtime (and, for hydration, from the orchestrator where ABCA already loads memory today). The orchestrator still owns admission and lifecycle; it does not become a chat server.

**Where auth, logging, monitoring, and cost sit**

| Concern | Place in the combined picture |
|---|---|
| **Authentication** | Edge of each entry path (Cognito JWT / webhook HMAC for coding tasks; JWT middleware on chat `/invocations`). Gateways re-check caller identity (see Memory gateway `get_caller_user_id()` — scopes by authenticated user, not body `user_id`). |
| **Authorization** | Shared policy of *who may call which gateway*; agent-specific rules stay local (Cedar / HITL for risky coding tools; chat tool allowlists). |
| **Logging / monitoring** | Shared correlation ids (`task_id` / `session_id` / `user_id`) on every gateway hop; OpenTelemetry already appears in both stacks. |
| **Cost and usage** | Metered at the **LLM gateway** (and tool gateway) so one bill and one budget view cover chat tokens and coding tokens. ABCA’s per-task `cost_usd` / monthly hard-stop and LiteLLM usage become feeds into one Cost plane, not two independent ledgers. |

---

## 3. Shared vs agent-specific components

### Share (common infrastructure)

| Component | Exists today | Role when shared |
|---|---|---|
| **LLM gateway** | Agentic platform: LiteLLM (`service/litellm_gateway`, `LLMGatewayClient`) | Single door to Bedrock / other models; model swap without redeploying every agent |
| **Memory gateway** | Agentic platform: `memory_gateway` → PostgreSQL / AgentCore Memory backends; caller-scoped | One API for “get/upsert context”; namespaces separate chat sessions from coding episodes |
| **Retrieval gateway** | Agentic platform: `retrieval_gateway` → Bedrock KB / vector search | Shared knowledge search for both chat answers and coding context hydration |
| **Tool gateway / MCP** | Agentic platform: MCP tool servers; ABCA: **ADR-019 proposes** AgentCore Gateway | Common discovery + outbound auth; credentials stay out of agent containers |
| **Auth / identity** | Both: JWT at the edge; agentic platform propagates token to gateways | One identity story for “who is calling” |
| **Cost and usage tracking** | ABCA: task `cost_usd`, budgets, Bedrock attribution; LiteLLM: usage on proxy | Central meter + budgets tagged by `user_id`, agent type, `task_id` / `session_id` |
| **Logging / tracing** | Both: OTEL / events | Cross-fleet “why did this answer / PR cost X?” |

### Keep separate (agent-specific)

| Coding-only | Chat-only |
|---|---|
| Orchestrator (admit, queue, durable poll, finalize) | Interactive request/response and SSE streaming |
| Isolated runtime (sandbox, clone, branch, network egress) | Per-agent prompts and framework wiring (Strands / LangGraph / …) |
| Coding tools: git, bash allowlist, verify/lint/test, `ensure_pr` | Chat / domain tools that do not need a MicroVM |
| Task + TaskEvents + concurrency tables | Chat UX and short-latency SLOs |
| Human PR review as the merge gate | Human-in-the-loop approval patterns that pause a *conversation*, not a sandbox |
| Policies tied to repo Blueprint (model, turns, compute) | Per-agent product policies (tone, allowed skills) |

**Memory is shared as a *service*, not as a *bucket*.** Chat conversation history (session store) and coding “memory of past runs” (repo knowledge / episodes in ABCA `MEMORY.md`) both go through the Memory gateway, but with different namespaces and retention rules — the same pattern ABCA already uses with `/{repo}/knowledge/` and `/{repo}/episodes/`.

---

## 4. What the coding agent gains from shared gateways

### Centralised model access (LLM gateway)

Today ABCA invokes Bedrock largely from the agent runtime / Claude Code path. Putting those calls through the same LLM gateway the chat agents use means one place to add a model, cut a model, set rate limits, or turn on caching. Example: rolling from Sonnet to Haiku for `pr-review` becomes a gateway + Blueprint config change, not a custom wiring change in every compute backend.

### Reusing memory and retrieval

ABCA already hydrates “memory of past runs” before the agent edits code. A shared Memory / Retrieval gateway gives coding tasks the same operational path chat uses for “what did we discuss yesterday?” — with repo-scoped namespaces. Example: a coding task on `orders-service` retrieves prior failed approaches and a knowledge-base snippet about the team’s API conventions without the agent opening a database connection.

### Common tools through a standard interface

ADR-019’s Tool Gateway direction matches Figure 2’s MCP tool servers: the agent connects once; the gateway owns outbound credentials. Example: a read-only `get_invoice` tool (take-home E6) is onboarded once and offered to a billing chat agent *and*, if ever needed, to a coding agent — without stuffing API keys into the MicroVM.

### No direct cloud credentials in agents

Agentic platform rule: agents call gateways; IRSA lives on gateway service accounts. Coding agents already try to shrink blast radius (SessionRole, sandbox). Shared gateways extend that: model keys, KB credentials, and tool tokens are not sitting in the same process that runs untrusted repo code. Example: prompt injection in a cloned README cannot exfiltrate the Bedrock long-lived role if the runtime only holds a short-lived gateway token.

### Centralised auth, logging, and cost

One identity propagates to gateways; one usage stream answers “what did user X spend on chat vs coding this week?” ABCA’s monthly budget admission and per-task caps stay, but they can read the same meter chat uses. Example: a runaway chat loop and a stuck coding session both deplete the same team budget and trip the same hard-stop.

### Easier model or backend changes

Swap LiteLLM → another proxy, or Postgres memory → AgentCore Memory, behind the gateway. Coding and chat keep their clients. Example: moving embeddings to a new model id is a gateway config change (`litellm_config.yaml` style), not an ABCA + chat dual rewrite.

---

## 5. What would be difficult?

### Different model needs and context sizes

Coding tasks often need long context (large diffs, multi-file edits, many tool turns) and hours-long sessions. Chat wants low latency and smaller windows. A single gateway must support different models, timeouts, and token budgets per *caller type* without forcing chat to wait on coding-sized limits — or coding to be starved by chat rate limits.

### Different permissions and security

A chat agent answering HR questions must not gain git push. A coding agent with sandbox bash must not read another user’s session transcript. Shared gateways need fine-grained authZ (scopes, audiences, Cedar-like tool policy) so “shared” does not mean “same privileges.”

### Repository access and code execution

Clone, commit, and test only belong in the isolated runtime. Those capabilities must **not** be exposed as general MCP tools to chat agents. The Tool gateway can host both, but registration and allowlists must stay agent-type aware.

### Keeping memory and user data isolated

Memory gateway already scopes by authenticated caller (`caller_identity.py`). Coding memory is repo-scoped. Cross-product leakage (chat summarising another user’s coding episodes, or a coding agent loading private chat) is a design failure unless namespaces + auth checks are mandatory on every read/write.

### Performance, scale, and gateway bottlenecks

Chat traffic is chatty and latency-sensitive. Coding traffic is bursty and heavy. One LLM gateway can become the single point of overload. Need separate pools / priorities / quotas per agent class, even on one logical gateway.

### Different tool requirements

Calculator and KB search are fine for chat. Coding needs repo-local tools and egress-restricted bash. Forcing everything through one MCP catalog without semantic search and per-agent allowlists either blows the prompt or over-grants tools.

---

## 6. Two biggest risks of sharing

### Risk 1 — Cross-agent data leakage through shared memory or tools

**Why it is a risk:** Shared Memory and Retrieval are high-value and high-sensitivity. A bug that trusts `user_id` from the request body, or a tool that accepts arbitrary ids, lets one product read the other’s data. Coding sandboxes already run semi-untrusted content (repo files, issue text); that content should never be a path into chat session stores.

**Example:** A prompt-injected GitHub issue tells the coding agent to call a memory API with another employee’s `session_id`. If the gateway does not force the authenticated principal (as `get_caller_user_id()` does for chat), yesterday’s private conversation lands in a PR description.

**Mitigation:** Fail closed on identity (gateway derives principal from JWT / mTLS, never from body alone). Hard namespace isolation (`chat/*` vs `coding/{repo}/*`). Separate tool allowlists per agent type. Integration tests that try cross-tenant and cross-product reads and expect deny. Keep coding execution tools off the chat catalog.

### Risk 2 — Shared gateway outage or brownout takes down both fleets

**Why it is a risk:** Figure 2’s strength — one door to models — is also a single failure domain. If the LLM gateway or its Redis / auth dependency dies, chat stops answering *and* coding agents stop mid-task. Cost tracking that blocks admission on gateway errors can amplify an outage into a full platform freeze.

**Example:** A bad LiteLLM config deploy spikes 5xx. Support chat is down during an incident, while ABCA tasks pile up in `RUNNING` / fail hydration, and on-call loses both the bot that explains runbooks and the agent that would patch them.

**Mitigation:** Treat gateways as tier-0: multi-AZ, health checks, progressive delivery. Separate rate-limit pools so coding bursts do not drown chat. Define fail-open vs fail-closed per concern (ABCA already fail-opens some memory loads; auth and guardrails stay fail-closed). Cache last-known model routing; give coding tasks a degraded path only where safe (e.g. memory enrichment skip), never silent skip of auth. Clear SLOs and load-shed by agent class.

---

## 7. Final recommendation

**Share the platform plane:** LLM gateway, Memory gateway (namespaced), Retrieval gateway, Tool gateway / MCP, identity propagation, observability, and cost/usage metering.

**Keep separate the product planes:** coding orchestrator, isolated runtime, PR + human review, and coding-only tools/policies; chat agent servers, streaming UX, and chat-only tools/prompts.

**Why this is a good approach for the company:** It matches how each repo already thinks — ABCA separates deterministic orchestration from agentic work; the agentic platform refuses to let agents hold cloud credentials and routes through gateways. Unifying the gateways gives one place to secure models, memory, tools, and spend, without pretending a long-running sandbox and a low-latency chat turn are the same product. Share the doors; keep the rooms.

---

## Appendix — mapping to existing artifacts (for the interview)

| Combined idea | Coding (ABCA) | Chat (agentic platform) |
|---|---|---|
| Orchestrator | `cdk/.../orchestrate-task.ts`, `Orchestrator.md` | n/a (request-scoped FastAPI) |
| Isolated runtime | AgentCore / ECS / MicroVM; `agent/src/pipeline.py` | n/a |
| Agent server | Agent container exposes `/invocations` for compute, not end users | `agent/agentic_chat/server.py` |
| LLM gateway | Direct Bedrock / Claude Code today → **route via shared LLM gateway (proposed)** | `LLMGatewayClient` → LiteLLM |
| Memory | `MemoryStore` / AgentCore Memory; hydrate in orchestrator | `MemoryGatewayClient` → `memory_gateway` |
| Retrieval | Context hydration + KB-style knowledge in memory tiers | `RetrievalGatewayClient` → `retrieval_gateway` |
| Tools | Allowlisted CLI tools; **ADR-019 Tool Gateway (proposed)** | MCP servers under `mcp_server/` |
| Cost | `cost_usd`, budgets, Bedrock attribution docs | LiteLLM usage / gateway metering |
| Auth | Cognito JWT / webhook HMAC; SessionRole for tenant data | JWT middleware; gateway caller scoping |
