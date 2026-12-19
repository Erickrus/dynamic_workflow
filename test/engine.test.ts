import { test } from "node:test";
import assert from "node:assert/strict";
import { Scheduler } from "../src/workflow/scheduler.ts";
import { runWorkflow } from "../src/workflow/engine.ts";
import type { Backend } from "../src/backends/backend.ts";

test("Scheduler.parallel bounds concurrency", async () => {
  const s = new Scheduler({ concurrency: 2 });
  let maxActive = 0;
  let active = 0;

  await s.parallel([1, 2, 3, 4, 5], async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return n * 2;
  });

  assert.equal(maxActive, 2);
});

test("engine runs phases in order and passes results", async () => {
  const calls: string[] = [];
  const backend: Backend = {
    runAgent: async (agent, req) => {
      calls.push(`${agent.name}:${req.brief}`);
      return { ok: true, data: req.schema ? { index_entries: 1, changes: [] } : { summary: "done" } };
    },
  };

  const result = await runWorkflow(
    {
      name: "w",
      phases: [
        { title: "a", run: async (step) => {
          const rs = await step.parallel(["x", "y"], (f) => step.agent({ agent: "analyzer", brief: f }));
          return rs.map((r) => r.ok);
        } },
        { title: "b", run: async (step, prev) => {
          const org = await step.agent({ agent: "organizer", brief: "tidy", schema: { type: "object" } });
          return { count: (prev as boolean[]).length, index_entries: (org.data as any).index_entries };
        } },
      ],
    },
    { agents: { analyzer: { name: "analyzer", model: "m", system: "" }, organizer: { name: "organizer", model: "m", system: "" } }, backend, workDir: "/tmp" },
  );

  assert.deepEqual(result, { count: 2, index_entries: 1 });
  assert.equal(calls.length, 3);
});

test("engine records agent failure without stopping the run", async () => {
  const backend: Backend = {
    runAgent: async (agent, req) => {
      if (req.brief === "bad") return { ok: false, reason: "boom" };
      return { ok: true, data: { summary: "ok" } };
    },
  };

  const result = (await runWorkflow(
    {
      name: "w",
      phases: [
        { title: "a", run: async (step) => {
          const rs = await step.parallel(["bad", "good"], (f) => step.agent({ agent: "analyzer", brief: f }));
          return { ok: rs.filter((r) => r.ok).length, fails: rs.filter((r) => !r.ok).map((r) => r.reason) };
        } },
      ],
    },
    { agents: { analyzer: { name: "analyzer", model: "m", system: "" } }, backend, workDir: "/tmp" },
  )) as { ok: number; fails: string[] };

  assert.equal(result.ok, 1);
  assert.deepEqual(result.fails, ["boom"]);
});
