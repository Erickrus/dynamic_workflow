import { join } from "node:path";
import { tmpdir } from "node:os";
import { executeWorkflowProgram, compileProgram } from "../src/workflow/dynamic.ts";
import { MockBackend } from "../src/backends/mock.ts";
import type { AgentDefinition } from "../src/types.ts";

const agents: Record<string, AgentDefinition> = {
  reviewer: {
    name: "reviewer",
    model: "claude-haiku-5-5",
    system: "You review one item and report a verdict. The item is in your brief.",
  },
  summarizer: {
    name: "summarizer",
    model: "claude-haiku-5-5",
    system: "You summarize the combined results once.",
  },
};

async function main(): Promise<void> {
  const workDir = join(tmpdir(), "dynamic-workflow-example");

  const program = compileProgram(`
    const items = ["alpha", "beta", "gamma"];
    return await step.workflow({
      name: "Review then summarize",
      description: "One reviewer per item, then one summarizer.",
      phases: [
        { title: "Review each item", run: async (step) => {
          const rs = await step.parallel(items, (item) => step.agent({
            agent: "reviewer", brief: "Review: " + item
          }));
          return rs;
        } },
        { title: "Summarize", run: async (step, results) => {
          const summary = await step.agent({
            agent: "summarizer", brief: "Summarize the reviews."
          });
          return { reviewed: results.filter((r) => r.ok).length, summary: summary.output };
        } }
      ]
    });
  `);

  const result = await executeWorkflowProgram(program, agents, new MockBackend(), workDir);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
