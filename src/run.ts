#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AgentDefinition, RunEvent } from "./types.ts";
import type { Backend } from "./backends/backend.ts";
import { compileProgram, executeWorkflowProgram } from "./workflow/dynamic.ts";

/**
 * Workflow runner — the execution "hands" a lead agent (e.g. opencode, guided
 * by the dynamic-workflow skill) invokes through its bash tool.
 *
 *   node src/run.ts <spec.json>
 *
 * The spec is a lead-authored workflow program:
 *
 *   { "mode": "program", "workDir": "...", "agents": {...}, "program": "..." }
 *
 * `program` is the body of an async function of `step` that returns a value
 * (usually `return await step.workflow({...})`). See the skill.
 *
 * Result JSON is printed to stdout; progress lines go to stderr so stdout stays
 * clean for the caller to parse.
 */

type BackendKind = "mock" | "claude" | "acp" | "pi";

interface ProgramSpec {
  mode: "program";
  /** Working directory the agents run in. */
  workDir: string;
  backend?: BackendKind;
  concurrency?: number;
  /** Predefined agents the program may call by name. */
  agents: Record<string, AgentDefinition>;
  /**
   * The workflow program: the BODY of an async function of `step`. It should
   * `return await step.workflow({...})` (or any value). See the skill.
   */
  program: string;
}

async function makeBackend(kind: BackendKind | undefined, workDir: string): Promise<Backend | undefined> {
  if (kind === "acp") {
    const { AcpBackend } = await import("./backends/acp.ts");
    return new AcpBackend({ cwd: workDir });
  }
  if (kind === "claude") {
    const { ClaudeBackend } = await import("./backends/claude.ts");
    return new ClaudeBackend();
  }
  if (kind === "pi") {
    const { PiBackend } = await import("./backends/pi.ts");
    return new PiBackend({ cwd: workDir });
  }
  if (kind === "mock" || kind === undefined) {
    const { MockBackend } = await import("./backends/mock.ts");
    return new MockBackend();
  }
  throw new Error(`unknown backend '${kind}'`);
}

const onEvent = (ev: RunEvent): void => {
  if (ev.type === "phase.start") process.stderr.write(`▶ phase: ${ev.title}\n`);
  else if (ev.type === "phase.end") process.stderr.write(`■ phase: ${ev.title}\n`);
  else if (ev.type === "agent.start") process.stderr.write(`  · ${ev.agent}: ${ev.brief.slice(0, 70)}\n`);
  else if (ev.type === "agent.end" && !ev.ok) process.stderr.write(`  ✗ ${ev.agent}: ${ev.reason}\n`);
};

async function runProgram(spec: ProgramSpec): Promise<unknown> {
  const workDir = resolve(spec.workDir);
  const backend = await makeBackend(spec.backend, workDir);
  if (!backend) throw new Error("no backend");
  const program = compileProgram(spec.program);
  try {
    const result = await executeWorkflowProgram(program, spec.agents, backend, workDir, {
      concurrency: spec.concurrency,
      onEvent,
    });
    return { result, workDir };
  } finally {
    await (backend as { close?: () => Promise<void> }).close?.();
  }
}

async function main(): Promise<void> {
  const specPath = process.argv[2];
  if (!specPath) {
    process.stderr.write("usage: node src/run.ts <spec.json>\n");
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(resolve(specPath), "utf8")) as ProgramSpec;

  if (spec.mode !== "program") {
    throw new Error(`unknown mode '${(spec as { mode?: string }).mode}' (expected "program")`);
  }

  const out = await runProgram(spec);
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
