# Getting started

## Requirements

- **Node.js ≥ 23.6** (native TypeScript type-stripping; the project needs no
  build step or runtime dependencies). Node 24 is tested.

No install is required. If you want the real Claude backend, install the
optional SDK and set an API key (see below).

## Run the tests

```bash
npm test
```

15 tests cover the scheduler's concurrency bounds, the engine's phase sequencing
+ failure isolation, the lead-authored JS program, and the opencode (ACP)
backend driven through a fake transport.

## Run the example

```bash
npm run example
```

Executes a lead-authored JavaScript program (a two-phase "review then
summarize" workflow) against the mock backend and prints the result.

## Run from a spec file (and visualize it)

The spec-file runner is what a lead agent (e.g. opencode via the
`dynamic-workflow` skill) invokes. A spec is JSON declaring the worker agents
and the `program` (the body of an async function of `step`):

```bash
# preview the shape first (read-only; no agents, no processes)
dynamic-workflow-visualize examples/specs/program.json --format tree

# then execute it (result JSON on stdout, progress on stderr)
dynamic-workflow examples/specs/program.json
```

If you haven't installed globally, run from the repo root with
`node src/visualize.ts …` / `node src/run.ts …` instead. See
[`installing.md`](./installing.md) for the global install.

See [`visualizing.md`](./visualizing.md) for the diagram/tree formats and
[`workflow-dsl.md`](./workflow-dsl.md) for writing your own `program` spec.

## Use the real Claude backend

```bash
npm install @anthropic-ai/sdk
export ANTHROPIC_API_KEY=...
```

The Claude backend runs a tool-use loop: an agent can `read`/`write`/`edit`/
`glob`/`grep` the working directory, then returns its reply; a `schema` request
makes it reply with structured JSON (parsed into `StepResult.data`).

## Use the opencode (ACP) backend

Instead of calling the Anthropic API directly, you can drive a local
[opencode](https://opencode.ai) coding agent over ACP (Agent Client Protocol).
Each agent gets its own `opencode acp` process and session, so every worker has
an isolated context. Requires the `opencode` CLI on `PATH`.

`AcpBackend` is a drop-in `Backend`. One agent = one client = one `opencode acp`
process = one session; clients are pooled per agent name and torn down on
`backend.close()`. Options:

- `bin` — opencode executable (default `"opencode"`).
- `cwd` — working directory for every client (defaults to the run's working
  directory).
- `injectSystem` — `"prepend-first"` (default) / `"every"` / `"none"`: how the
  agent's system prompt is applied to its session.
- `reuseSessionAcrossTurns` — keep one session across an agent's turns (context
  accumulates) instead of a fresh session per turn (default `false`).
- `modelMap` — rewrite the model id opencode receives (e.g. add a provider
  prefix).

The transport is a TypeScript port of `chat/acp_client.py`: JSON-RPC over the
child process's stdio, an HTTP/SSE side channel for auto-answering interactive
questions, and a local filesystem bridge for `fs/read_text_file` /
`fs/write_text_file`.

## Use the pi backend

Instead of opencode, you can drive a local [pi](https://github.com/earendil-works/pi)
coding agent over its RPC mode (`pi --mode rpc`). Each agent gets its own
`pi --mode rpc` process and session, so every worker has an isolated context.
Requires the `pi` CLI on `PATH`.

`PiBackend` is a drop-in `Backend` with the same options as `AcpBackend`:

- `bin` — pi executable (default `"pi"`).
- `cwd` — working directory for every client (defaults to the run's working
  directory).
- `injectSystem` — `"prepend-first"` (default) / `"every"` / `"none"`.
- `reuseSessionAcrossTurns` — keep one session across an agent's turns instead
  of a fresh session per turn (default `false`).
- `modelMap` — rewrite the model id pi receives (e.g. add a provider prefix).

The transport is a TypeScript port of `chat/acp_pi.py`: JSONL over the child
process's stdio — `prompt` / `new_session` / `set_model` / `get_state` /
`get_last_assistant_text` commands, with `message_update` (text deltas) and
`agent_settled` events. Pi auto-approves tool calls; the client passes
`--approve` so project resources load without an interactive trust prompt.

## Notes on the mock backend

`MockBackend` implements the same contract as the Claude backend but with no
model: every agent turn succeeds and returns a stub (an empty object when a
schema is requested). It is for tests and demos — for real work use
`ClaudeBackend` or `AcpBackend`.
