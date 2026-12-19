# The `step` DSL and the dynamic contract

## The DSL

A workflow is a JavaScript program written against a `step` object:

| Method | Signature | Meaning |
| --- | --- | --- |
| `step.agent` | `({ agent, brief, schema? }) => Promise<StepResult>` | Run one predefined agent with a task `brief`. Returns `{ ok, reason?, output?, data? }`; `data` is the JSON-parsed reply when `schema` is given. |
| `step.parallel` | `(items, fn) => Promise<StepResult[]>` | Run `fn(item)` for each item concurrently (bounded), preserving order. |
| `step.workflow` | `(def) => Promise<unknown>` | Run a nested workflow; phases run in order, each receiving the previous phase's return value. |

There is no `step.sequential`: the official DSL orders work with a plain `for`
loop around `step.parallel` (finish one group before starting the next).

A `StepResult` is `{ ok: boolean; reason?: string; output?: string; data?: unknown }`.
A failing agent returns `{ ok: false, reason }` and **does not stop the run**.

## A workflow definition

```ts
const definition: WorkflowDefinition = {
  name: "Review then summarize",
  phases: [
    { title: "Review each item", run: async (step) => {
        const rs = await step.parallel(items, (item) => step.agent({
          agent: "reviewer", brief: `Review: ${item}`,
        }));
        return rs;
    }},
    { title: "Summarize", run: async (step, results) => {
        const summary = await step.agent({ agent: "summarizer", brief: "Summarize." });
        return { reviewed: results.filter((r) => r.ok).length, summary: summary.output };
    }},
  ],
};
```

## The dynamic part

The workflow is **not pre-authored** — it is produced at runtime by a lead agent
writing a JavaScript program against the `step` DSL. `compileProgram` +
`executeWorkflowProgram` compile and execute that program:

```ts
import { compileProgram, executeWorkflowProgram } from "./src/index.ts";

const program = compileProgram(`
  const items = ["a", "b", "c"];
  return await step.workflow({
    name: "W",
    phases: [ /* … one agent per item, then a consolidation step … */ ],
  });
`);

await executeWorkflowProgram(program, agents, backend, workDir);
```

In a real Managed Agents deployment the lead agent *writes* that program; here
we compile and execute it locally, faithfully to the platform's contract.

## Concurrency cap

The scheduler caps in-flight agent steps at `concurrency` (default 20). The
platform's own limit is **1,000 agents over a run's whole lifetime** (it returns
`thread_limit_error` beyond that), not a fixed concurrency number; the default of
20 is a local choice, independent of any platform number.
