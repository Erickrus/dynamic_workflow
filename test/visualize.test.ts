import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { compileProgram } from "../src/workflow/dynamic.ts";
import { toMermaid, toTree, type CapturedWorkflow } from "../src/visualize.ts";
import type { Step, StepResult, WorkflowDefinition } from "../src/types.ts";

/**
 * The visualizer's RecordingStep is internal; re-derive the same capture here by
 * running a program against a recording step built from the public Step shape,
 * to assert structure + rendering. (The CLI path is exercised end-to-end in the
 * repo's manual checks.)
 */
function capture(program: (step: Step) => unknown): Promise<CapturedWorkflow> {
  const wf: CapturedWorkflow = { name: "(workflow)", phases: [] };
  let current: CapturedWorkflow["phases"][number] | undefined;
  let inParallel = false;

  const step: Step = {
    agent: (req) => {
      const phase = current!;
      const kind = inParallel ? "parallel" : "single";
      const schema = !!req.schema;
      const g = phase.groups.find((x) => x.agent === req.agent && x.kind === kind && x.schema === schema);
      if (g) g.count++;
      else phase.groups.push({ kind, agent: req.agent, count: 1, schema });
      return Promise.resolve<StepResult>({ ok: true, output: "", data: schema ? {} : undefined });
    },
    parallel: async (items, fn) => {
      const was = inParallel;
      inParallel = true;
      try {
        const out: StepResult[] = [];
        for (let i = 0; i < items.length; i++) out.push(await fn(items[i], i));
        return out;
      } finally {
        inParallel = was;
      }
    },
    workflow: async (def: WorkflowDefinition) => {
      wf.name = def.name;
      wf.description = def.description;
      let prev: unknown;
      for (const p of def.phases) {
        current = { title: p.title, detail: p.detail, groups: [] };
        wf.phases.push(current);
        prev = await p.run(step, prev);
      }
      return prev;
    },
  };
  return Promise.resolve(program(step)).then(() => wf);
}

test("visualizer captures phases, parallel width, and schema", async () => {
  const program = compileProgram(`
    const files = ["a", "b", "c"];
    return await step.workflow({
      name: "W", description: "d",
      phases: [
        { title: "Analyze", run: async (step) => {
          await step.parallel(files, (f) => step.agent({ agent: "analyzer", brief: "read " + f }));
        } },
        { title: "Organize", run: async (step) => {
          await step.agent({ agent: "organizer", brief: "tidy", schema: { type: "object" } });
        } }
      ]
    });
  `);
  const wf = await capture(program);

  assert.equal(wf.name, "W");
  assert.equal(wf.phases.length, 2);
  assert.deepEqual(wf.phases[0].groups, [{ kind: "parallel", agent: "analyzer", count: 3, schema: false }]);
  assert.deepEqual(wf.phases[1].groups, [{ kind: "single", agent: "organizer", count: 1, schema: true }]);
});

test("toTree and toMermaid render the captured shape", async () => {
  const program = compileProgram(`
    return await step.workflow({ name: "W", phases: [
      { title: "A", run: async (step) => { await step.parallel(["x","y"], (f) => step.agent({ agent: "w", brief: f })); } }
    ]});
  `);
  const wf = await capture(program);

  const tree = toTree(wf);
  assert.match(tree, /Workflow: W/);
  assert.match(tree, /Phase 1: A/);
  assert.match(tree, /w × 2 \(parallel\)/);

  const mmd = toMermaid(wf);
  assert.match(mmd, /^flowchart TD/);
  assert.match(mmd, /subgraph P0\["Phase 1: A"\]/);
  assert.match(mmd, /w × 2 \(parallel\)/);
});
