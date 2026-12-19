# Dynamic Workflow

A working, self-contained TypeScript implementation of a Claude Managed Agents
"dynamic workflow": a lead agent emits a multi-agent workflow as a JavaScript
program against a `step` DSL (`step.workflow`, `step.parallel`, `step.agent`),
and the engine executes it across worker agents.

- **No build step, no runtime deps** — runs on Node ≥ 23.6 via native type-stripping.
- **Works offline** — deterministic mock backend by default; optional real Claude backend.

## Install globally

```bash
npm install -g .        # registers `dynamic-workflow` and `dynamic-workflow-visualize`
```

```bash
dynamic-workflow <spec.json>                            # run a workflow
dynamic-workflow-visualize <spec.json> [--format tree]  # preview its shape (read-only)
```

```bash
npm test          # 15 tests
npm run example   # end-to-end demo
```

Full documentation is in [`docs/`](./docs/README.md):

- [`docs/installing.md`](./docs/installing.md) — global install + opencode skill setup
- [`docs/architecture.md`](./docs/architecture.md) — components & data flow
- [`docs/workflow-dsl.md`](./docs/workflow-dsl.md) — the `step` DSL & dynamic contract
- [`docs/getting-started.md`](./docs/getting-started.md) — run, test, CLI, Claude backend
