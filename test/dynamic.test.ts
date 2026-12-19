import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeWorkflowProgram, compileProgram } from "../src/workflow/dynamic.ts";
import { MockBackend } from "../src/backends/mock.ts";
import type { AgentDefinition } from "../src/types.ts";

test("dynamic workflow program (lead-authored JS) runs against the DSL", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "dw-work-"));
  const agents: Record<string, AgentDefinition> = {
    analyzer: { name: "analyzer", model: "m", system: "" },
    organizer: { name: "organizer", model: "m", system: "" },
  };

  const program = compileProgram(`
    const items = ["a", "b", "c"];
    return await step.workflow({
      name: "w",
      phases: [
        { title: "Analyze", run: async (step) => {
          const rs = await step.parallel(items, (f) => step.agent({ agent: "analyzer", brief: "read " + f }));
          return rs;
        } },
        { title: "Organize", run: async (step, results) => {
          const org = await step.agent({ agent: "organizer", brief: "tidy", schema: { type: "object", properties: { index_entries: { type: "integer" }, changes: { type: "array", items: { type: "string" } } } } });
          return { ok: results.filter((r) => r.ok).length, index_entries: org.data?.index_entries };
        } }
      ]
    });
  `);

  const result = (await executeWorkflowProgram(program, agents, new MockBackend(), workDir)) as {
    ok: number;
    index_entries?: number;
  };

  assert.equal(result.ok, 3);
});
