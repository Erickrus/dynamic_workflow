# Verification: this repo vs. the official Anthropic implementation

Date: 2026-12-19. Verified against:

- **Dreams API** — <https://platform.claude.com/docs/en/managed-agents/dreams>
  (beta headers `managed-agents-2026-04-01`, `dreaming-2026-04-21`)
- **Cookbook: "Dreaming with a dynamic workflow"** —
  <https://platform.claude.com/cookbook/managed-agents-cma-dreaming-with-a-dynamic-workflow>
- **Workflow runs** — <https://platform.claude.com/docs/en/managed-agents/workflow-runs>
- **Session threads** — <https://platform.claude.com/docs/en/managed-agents/session-threads>
- **Changelog: dynamic workflows beta** —
  <https://claude.com/changelog/managed-agents-dynamic-workflows-beta>

### What the workflow-runs / threads docs confirm or correct

- **Model of execution matches the repo.** "The server runs a workflow in the
  background… a program that the primary thread's agent writes." Phases run "one
  at a time, in the order of `phases`… each at most once" — exactly the repo's
  `runPhases` loop (`engine.ts:82-101`). ✅
- **Per-agent isolated context is official.** "Each thread has its own
  conversation history." This directly backs the port's decision that **each
  agent gets its own session** (no cross-agent reuse). ✅
- **Failure isolation matches.** "When one of its agents fails, the server…
  runs that agent once more… the run's other agents keep working." The repo's
  `makeRunAgent` records `{ok:false,reason}` without stopping (`engine.ts:56-65`).
  ✅ (The repo does not implement the one-retry-on-new-thread; optional to add.)
- **Correction — the "64 concurrent threads" claim is wrong.** Earlier docs
  said the platform caps a run at 64 concurrent threads.
  The official limit is **1,000 agents over a run's whole lifetime**
  (`thread_limit_error`), with no stated fixed concurrency number; run lifetime
  defaults to 24h. The repo's default scheduler cap of 20 is a reasonable local
  choice but should not be described as "the platform's 64-thread cap."
- **Enable flag confirmed.** `multiagent: { type: "multiagent_20261001",
  workflows: { type: "enabled", predefined_agents: [...] } }` — matches the
  cookbook extraction.

## Scope of this port

**The target is the generic dynamic-workflow engine + `step` DSL, not the dream.**
The dream (`src/dream/*`, analyzer/organizer prompts, the memory store) was only
*one example application* built on the workflow engine. It has been **removed**;
the engine, DSL, scheduler, and backends are what is being ported.

The **only** substantive change in the port is the execution backend:

> **Anthropic Claude (Messages API / Claude Code) → opencode (via ACP).**

The DSL (`step.workflow/parallel/agent`), the engine, the scheduler, `Phase`,
and `StepResult` are all backend-agnostic and stay exactly as they are. The seam
is the single `Backend.runAgent(agent, req, ctx)` interface.

## TL;DR

There are **two distinct official things**, and they must not be conflated:

1. **Dreams API** (`client.beta.dreams.*`) — a managed, server-side async job.
   You POST a memory store + sessions, poll `status`, read `outputs`. This repo
   does **not** implement this, and is not trying to.
2. **The cookbook "dynamic workflow"** — a lead agent *writes a JavaScript
   program* against a `step` DSL; Anthropic's Managed Agents platform *executes*
   that program inside a session. **This repo reimplements this DSL contract.**

Against (2), the repo's core shapes are **accurate**. Two invented DSL members
(`step.sequential`, `step.agent({ input })`) do **not** exist in the official
cookbook and should be removed for strict fidelity. The repo also executes the
DSL *itself* (Node) over the plain Messages API rather than being a *client* of
the platform's workflow runtime — which is correct and intended for the opencode
port, but means it is not "calling the official API."

## Symbol-by-symbol alignment (vs. the cookbook DSL)

| Repo symbol | Official cookbook | Verdict |
| --- | --- | --- |
| `step.workflow({ name, description, phases })` | `step.workflow({ name, description, phases })` | ✅ match |
| `Phase { title, detail?, run }` | `{ title, detail, run }` | ✅ match |
| `run: async (step, previous)` | `async (step)` / `async (step, results)` | ✅ match |
| `step.parallel(items, fn) → StepResult[]` | `step.parallel(groups[gi], fn)` | ✅ match |
| `step.agent({ agent, brief, schema? })` | `step.agent({ agent, brief, schema? })` | ✅ match |
| `StepResult { ok, reason, output?, data? }` | `rs[i].ok`, `rs[i].reason`, schema → parsed data | ✅ match |
| No timeout on `step.agent` | "*step.agent accepts no timeout option and refuses a step that carries one*" | ✅ match (enforce it) |
| `step.sequential(items, fn)` | **absent** — ordering is a plain `for` loop around `step.parallel` | ❌ invented, remove |
| `step.agent({ input })` | **absent** — the transcript path is named inside `brief`; agent reads it with file tools | ❌ invented, remove |

## Prompts & models

The dream's lead / analyzer / organizer / work-request prompts lived in
`src/dream/prompts.ts` and matched the cookbook's intent and structure; they were
removed along with the dream application (out of scope for this port). The
generic engine imposes no prompt or model requirements — `AgentDefinition`
carries a `system` prompt and a `model` id, which the backend applies however it
wants.

## Structural gaps (how the official platform really works)

These are **not bugs** in the repo — they're the difference between
"reimplementing the DSL" and "being a client of the platform." Listed so the
distinction is explicit.

1. **Agents are server resources officially.** The cookbook creates agents with
   `client.beta.agents.create(name, model, system, tools, ...)` and registers
   them on a lead via:
   ```python
   multiagent = {
     "type": "multiagent_20261001",
     "workflows": { "type": "enabled",
                    "inline_agents": {"type": "disabled"},
                    "predefined_agents": workers },
     "subagents": {"type": "disabled"},
   }
   ```
   The repo models these as a local `AgentDefinition` struct. ✅ for local reuse,
   but it is not the `beta.agents` resource.

2. **The platform executes the program; the lead only authors it.** Officially
   the lead agent *emits* the `step.*` JS from the work-request message, and
   Anthropic runs it inside a session. The repo executes the DSL itself in
   `src/workflow/engine.ts` (`compileProgram` + `executeWorkflowProgram` is the
   local stand-in for "lead emits the program"). ✅ intended for a local runtime.

3. **Backend is the plain Messages API, not sessions/workflows.**
   `src/backends/claude.ts` runs a hand-rolled tool-use loop over
   `messages.create`. The official path uses `client.beta.sessions` +
   `sessions.events.send(... user.message ...)` and the toolset tag
   `agent_toolset_20260401`. ✅ fine for a self-contained runtime.

4. **Toolset shape differs.** Official tools are declared per-agent as
   `agent_toolset_20260401` with a `default_config` + per-name `configs` under an
   `auto` permission policy. The repo uses a flat `tools: string[]`
   (`read/write/edit/glob/grep`). ✅ equivalent in spirit, different shape.

## The Dreams API (for completeness — not implemented here)

If the goal were ever to wrap the *managed* Dreams endpoint instead of
re-implementing the workflow, the surface is:

- `client.beta.dreams.create({ inputs: [{type:"memory_store",...},{type:"sessions",...}], model, instructions })`
- `client.beta.dreams.retrieve(id)` → `status` in
  `pending | running | completed | failed | canceled`, `outputs[]`, `usage`
- `client.beta.dreams.cancel(id)` / `.archive(id)` / `.list({limit})`
- Requires beta header `dreaming-2026-04-21`.

This repo deliberately targets the **DIY cookbook workflow**, not this endpoint.

## Coupling map (what the port actually touches)

Grepped the whole `src/` tree for Claude/Anthropic coupling:

- **`src/backends/claude.ts`** — the *only* file that talks to Anthropic
  (`@anthropic-ai/sdk`, `messages.create`, the tool-use loop). This is the seam
  the opencode `AcpBackend` replaces.
- **`src/backends/backend.ts`** — the backend-agnostic interface
  (`runAgent(agent, req, ctx) → { ok, output, data }`). Unchanged.
- **`src/workflow/*`, `src/types.ts`, `src/agents/tools.ts`** — fully
  backend-agnostic. Unchanged (except the two DSL removals below).
- **`src/backends/mock.ts`** — offline backend; succeeds every turn
  deterministically (no model). Used for tests and demos.
- The dream example application (`src/dream/*`, `src/memory/*`, `src/cli.ts`)
  has been **removed**; it was out of scope for the port.

So the port is: **add `src/backends/acp.ts` (TS translation of `acp_client.py`),
make it the backend, and remove the two non-cookbook DSL members.** Nothing in
the engine or DSL contract changes.

## Verdict

- **As a reimplementation of the cookbook's dynamic-workflow DSL: accurate**,
  after removing `step.sequential` and `step.agent({ input })`.
- **It is not** a client of the Dreams API or the Managed Agents workflow
  runtime — nor should it be, for the opencode port.
- **The opencode port is viable**: the `Backend.runAgent(agent, req, ctx)`
  contract is the only seam that must change. `acp_client.py` already maintains
  an opencode session over ACP (JSON-RPC/stdio + HTTP/SSE) and is a faithful
  basis for a TypeScript `AcpBackend`.
