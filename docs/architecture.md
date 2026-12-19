# Architecture

## Components

```mermaid
flowchart TD
    SPEC[spec.json<br/>program + agents] --> COMP[compileProgram]
    COMP --> ENG[engine.runWorkflow]
    ENG --> PH1[Phase 1<br/>step.parallel: one agent per item]
    PH1 --> PH2[Phase 2<br/>consolidation]
    PH2 --> RES[workflow result]
    ENG --> BE[Backend: Mock, Claude or Acp]
```

## The three layers

1. **Engine / scheduler** (`workflow/engine.ts`, `workflow/scheduler.ts`)
   Executes a `WorkflowDefinition` — a list of phases, each a function of a `step`
   object. The scheduler enforces bounded concurrency (default 20). Agent
   failures are isolated: a failing agent returns `{ ok: false, reason }` and
   does not stop the run.

2. **DSL** (`workflow/dynamic.ts`)
   The `step` object an authored workflow programs against:
   `agent`, `parallel`, `workflow`. `compileProgram()` wraps a
   JavaScript string body into a program the engine can run — this is the
   "dynamic" seam where a model's output becomes executable.

3. **Backend** (`backends/`)
   `Backend.runAgent(agent, req, ctx)` implements one agent turn. The **mock**
   backend deterministically succeeds every turn (offline, testable). The
   **claude** backend drives a real tool-use loop over the working directory.
   The **acp** backend runs each worker as an `opencode acp` process + session.

4. **File tools** (`agents/tools.ts`)
   `read`/`write`/`edit`/`glob`/`grep` over a root directory, sandboxed so a
   caller cannot escape it. Used by the Claude backend's tool loop.

## Data flow

1. A spec declares the worker agents (`agents`) and the workflow `program`.
2. `compileProgram()` turns the program body into a function of `step`.
3. `executeWorkflowProgram()` builds the `step` DSL and runs the program.
4. Each `step.workflow({ phases })` runs its phases in order, passing each
   phase's return value to the next; `step.parallel` fans out agent turns with
   bounded concurrency.
5. The workflow's final phase value is the run's result.

## Concurrency model

The `Scheduler.parallel` uses a worker-pool: `min(limit, items.length)` workers
pull indices from a shared cursor. Order of results is preserved. "Finish each
group before the next" pacing is expressed with a plain `for` loop around
`parallel`, matching the official DSL (which has no `sequential` primitive).

## Why errors don't crash the run

`makeRunAgent` catches backend exceptions and unknown-agent lookups, returning
`{ ok: false, reason }`. A failing agent is recorded and the run continues.
