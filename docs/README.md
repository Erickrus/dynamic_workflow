# Dynamic Workflow — reference implementation

A working, self-contained TypeScript implementation of a **Claude Managed Agents
"dynamic workflow"**, based on the cookbook
*"Dreaming with a dynamic workflow"* (`CMA_dreaming_with_a_dynamic_workflow.ipynb`).

It runs entirely with Node's built-in TypeScript support — **no build step, no
runtime dependencies** — and works offline via a deterministic mock backend. A
real Claude backend is included as an optional path.

## What it does

A **lead** agent writes a workflow as a small JavaScript program against a
`step` DSL (`step.workflow`, `step.parallel`, `step.agent`); the engine executes
that program across worker agents. Phases run in order, each fanning out to
bounded-parallel worker agents, with failures isolated so one bad agent does not
stop the run.

## Why "dynamic"

The workflow is not hardcoded. It is *produced at runtime* — by a lead agent
that writes a JavaScript program against the `step` DSL. This repo provides:

- `compileProgram()` / `executeWorkflowProgram()` — compile and execute a
  *lead-authored* JavaScript program (the exact shape the platform's lead agent
  emits).
- The `step` DSL itself (`agent`, `parallel`, `workflow`), the phase runner, and
  the bounded-concurrency scheduler.

## Quick start

```bash
# run the tests (15 tests, offline)
npm test

# run the end-to-end example (executes a lead-authored program on the mock backend)
npm run example
```

## Project layout

```
src/
  types.ts                 # shared types (Step, Phase, WorkflowDefinition, …)
  workflow/
    engine.ts              # runs a WorkflowDefinition; builds the `step` DSL
    scheduler.ts           # bounded-concurrency task pool (parallel)
    dynamic.ts             # compile + execute a lead-authored JS workflow program
  agents/
    tools.ts               # read/write/edit/glob/grep file tools (sandboxed)
  backends/
    backend.ts             # Backend interface (what "runs" an agent turn)
    mock.ts                # deterministic, offline backend (default)
    claude.ts              # real Claude Messages API backend (optional)
    acp.ts                 # opencode backend over ACP (AcpClient + AcpBackend)
    pi.ts                  # pi backend over RPC mode (PiClient + PiBackend)
  index.ts                 # public exports
  run.ts                   # spec-file runner (program mode)
  visualize.ts             # read-only workflow shape visualizer
examples/basic.ts          # end-to-end demo
test/                      # node:test suites
docs/                      # this documentation
```

See the other docs:

- [`installing.md`](./installing.md) — install globally + set up the opencode skill
- [`architecture.md`](./architecture.md) — components and data flow
- [`workflow-dsl.md`](./workflow-dsl.md) — the `step` DSL and the dynamic contract
- [`visualizing.md`](./visualizing.md) — preview a workflow as a Mermaid diagram / tree (read-only)
- [`getting-started.md`](./getting-started.md) — run, test, CLI, real Claude backend
