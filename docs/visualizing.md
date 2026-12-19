# Visualizing a workflow (read-only)

Preview the **shape** of a workflow — its phases, which agents run, how many run
in parallel — **before** you execute it. This is completely read-only: it starts
no agents, spawns no `opencode` process, and writes nothing. It works by running
the workflow against a *recording* `step` whose agent calls return stubs, so the
program reveals its structure without doing any work.

## TL;DR

```bash
# if installed globally (see installing.md)
dynamic-workflow-visualize examples/specs/program.json              # Mermaid diagram
dynamic-workflow-visualize examples/specs/program.json --format tree # ASCII tree

# or from the repo root, without installing
node src/visualize.ts examples/specs/program.json --format tree
```

Or via npm (note the `--` so args reach the script):

```bash
npm run visualize -- examples/specs/program.json --format tree
```

## Try it now (committed example)

The repo ships a ready-to-run spec so you can run the commands above verbatim:

- `examples/specs/program.json` — a **lead-authored** `step`-DSL program.

### ASCII tree output

```
$ node src/visualize.ts examples/specs/program.json --format tree
Workflow: Review then summarize
  (One reviewer per item, then one summarizer.)
├─ Phase 1: Review each item
│   └─ ⇉ reviewer × 3 (parallel)
└─ Phase 2: Summarize
    └─ → summarizer
```

Reading it:
- `├─ Phase N` — phases run top-to-bottom, in order.
- `⇉` — agents in a **parallel** fan-out; `→` — a **single** call.
- `× 3` — how many ran (here, one reviewer per item).
- `(parallel)` / `(schema)` — tags: ran concurrently / returns structured JSON.

### Mermaid output

```bash
$ node src/visualize.ts examples/specs/program.json
```

prints a fenced Mermaid block:

````
```mermaid
flowchart TD
  subgraph P0["Phase 1: Review each item"]
    P0_0["reviewer × 3 (parallel)"]
  end
  subgraph P1["Phase 2: Summarize"]
    P1_0["summarizer"]
  end
  P0 --> P1
```
````

Paste that into anything that renders Mermaid (GitHub, VS Code, the Mermaid Live
Editor at <https://mermaid.live>) to see the boxes-and-arrows diagram.

## Visualize your own workflow

The visualizer reads the **same spec file** the runner uses (see
[`getting-started`](./getting-started.md) and the skill). The spec declares the
worker `agents` and the `program` (the body of an async function of `step`).

```bash
node src/visualize.ts /path/to/your-spec.json --format tree
```

Because it only needs the spec's *structure*, the `backend` is ignored — you can
visualize an `acp` spec without opencode installed.

## Preview, then run

The intended flow (and what the skill tells a lead agent to do):

```bash
# 1. See the plan
node src/visualize.ts examples/specs/program.json --format tree

# 2. If it looks right, execute it (prints result JSON on stdout)
node src/run.ts examples/specs/program.json
```

## Programmatic API

If you already have a `CapturedWorkflow` (or build one), the renderers are
exported:

```ts
import { toMermaid, toTree } from "./src/index.ts";
console.log(toTree(captured));
console.log(toMermaid(captured));
```
