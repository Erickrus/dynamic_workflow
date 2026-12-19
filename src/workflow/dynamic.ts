import type { AgentDefinition, RunOptions, Step } from "../types.ts";
import type { Backend } from "../backends/backend.ts";
import { createStep } from "./engine.ts";

/**
 * The "dynamic" contract, faithful to the Managed Agents platform: a lead
 * agent *writes* a workflow as a JavaScript program against a `step` DSL
 * (`step.workflow`, `step.parallel`, `step.agent`), and
 * that program is executed here. Nothing about the workflow is pre-authored;
 * the program is produced at runtime.
 */

/**
 * Run a lead-authored workflow program (a function of `step`) against the DSL.
 */
export function executeWorkflowProgram(
  program: (step: Step) => unknown,
  agents: Record<string, AgentDefinition>,
  backend: Backend,
  workDir: string,
  opts?: RunOptions,
): Promise<unknown> {
  const step = createStep({ agents, backend, workDir, ...opts });
  return Promise.resolve(program(step));
}

/**
 * Compile a workflow program from source text. The text is the *body* of an
 * async function of `step` that returns (or awaits) a workflow. For example
 * the exact program the cookbook's lead agent emitted:
 *
 *   let files = [...]; let workDir = "..."; let groupSize = 20;
 *   function makeGroups() { ... } let groups = makeGroups();
 *   return await step.workflow({ name: "...", phases: [ ... ] });
 */
export function compileProgram(body: string): (step: Step) => unknown {
  const fn = new Function("step", `"use strict"; return (async () => {\n${body}\n})();`) as (
    step: Step,
  ) => unknown;
  return (step: Step) => fn(step);
}
