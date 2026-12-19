#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentRequest, Step, StepResult, WorkflowDefinition } from "./types.ts";
import { compileProgram } from "./workflow/dynamic.ts";

/**
 * Read-only workflow visualizer.
 *
 *   node src/visualize.ts <spec.json>                 # Mermaid (default)
 *   node src/visualize.ts <spec.json> --format tree   # ASCII tree
 *
 * It renders the SHAPE of a workflow without running it. It does this by
 * executing the workflow program against a **recording `step`** whose `agent`
 * calls return stubs — so no backend is created, no `opencode acp` process is
 * spawned, and nothing is written. Purely a structural probe.
 */

// ── Captured structure ───────────────────────────────────────────────────────

export interface CapturedGroup {
  kind: "parallel" | "single";
  agent: string;
  count: number;
  schema: boolean;
}
export interface CapturedPhase {
  title: string;
  detail?: string;
  groups: CapturedGroup[];
}
export interface CapturedWorkflow {
  name: string;
  description?: string;
  phases: CapturedPhase[];
}

/**
 * A `Step` that records structure instead of doing work. Agent calls return a
 * benign stub so the authored program keeps running and reveals its full shape.
 */
class RecordingStep implements Step {
  readonly captured: CapturedWorkflow = { name: "(workflow)", phases: [] };
  private current?: CapturedPhase;
  private inParallel = false;

  agent = (req: AgentRequest): Promise<StepResult> => {
    const phase = this.current ?? this.ensurePhase("(no phase)");
    const kind: CapturedGroup["kind"] = this.inParallel ? "parallel" : "single";
    const schema = !!req.schema;
    const existing = phase.groups.find((g) => g.agent === req.agent && g.kind === kind && g.schema === schema);
    if (existing) existing.count++;
    else phase.groups.push({ kind, agent: req.agent, count: 1, schema });
    return Promise.resolve({ ok: true, output: "", data: schema ? {} : undefined });
  };

  parallel = async <T>(items: readonly T[], fn: (item: T, index: number) => Promise<StepResult>): Promise<StepResult[]> => {
    const wasParallel = this.inParallel;
    this.inParallel = true;
    try {
      const out: StepResult[] = [];
      for (let i = 0; i < items.length; i++) out.push(await fn(items[i], i));
      return out;
    } finally {
      this.inParallel = wasParallel;
    }
  };

  workflow = async (def: WorkflowDefinition): Promise<unknown> => {
    this.captured.name = def.name;
    this.captured.description = def.description;
    let previous: unknown;
    for (const phase of def.phases) {
      this.current = { title: phase.title, detail: phase.detail, groups: [] };
      this.captured.phases.push(this.current);
      previous = await phase.run(this, previous);
    }
    this.current = undefined;
    return previous;
  };

  private ensurePhase(title: string): CapturedPhase {
    const p: CapturedPhase = { title, groups: [] };
    this.captured.phases.push(p);
    this.current = p;
    return p;
  }
}

// ── Capture from a spec ──────────────────────────────────────────────────────

async function captureFromSpec(spec: any): Promise<CapturedWorkflow> {
  const rec = new RecordingStep();
  if (spec.mode === "program") {
    const program = compileProgram(spec.program);
    await Promise.resolve(program(rec));
  } else {
    throw new Error(`unknown mode '${spec.mode}' (expected "program")`);
  }
  return rec.captured;
}

// ── Renderers ────────────────────────────────────────────────────────────────

function label(g: CapturedGroup): string {
  const base = g.count > 1 ? `${g.agent} × ${g.count}` : g.agent;
  const tags = [g.kind === "parallel" ? "parallel" : null, g.schema ? "schema" : null].filter(Boolean);
  return tags.length ? `${base} (${tags.join(", ")})` : base;
}

/** Render the captured workflow as a Mermaid flowchart. */
export function toMermaid(wf: CapturedWorkflow): string {
  const lines: string[] = ["flowchart TD"];
  const esc = (s: string) => s.replace(/"/g, "'");
  wf.phases.forEach((phase, pi) => {
    lines.push(`  subgraph P${pi}["Phase ${pi + 1}: ${esc(phase.title)}"]`);
    if (phase.groups.length === 0) {
      lines.push(`    P${pi}_empty["(no agents)"]`);
    } else {
      phase.groups.forEach((g, gi) => {
        lines.push(`    P${pi}_${gi}["${esc(label(g))}"]`);
      });
    }
    lines.push("  end");
  });
  for (let pi = 1; pi < wf.phases.length; pi++) lines.push(`  P${pi - 1} --> P${pi}`);
  return lines.join("\n");
}

/** Render the captured workflow as an ASCII tree. */
export function toTree(wf: CapturedWorkflow): string {
  const lines: string[] = [`Workflow: ${wf.name}`];
  if (wf.description) lines.push(`  (${wf.description})`);
  wf.phases.forEach((phase, pi) => {
    const lastPhase = pi === wf.phases.length - 1;
    const pBranch = lastPhase ? "└─" : "├─";
    lines.push(`${pBranch} Phase ${pi + 1}: ${phase.title}`);
    const cont = lastPhase ? "   " : "│  ";
    if (phase.groups.length === 0) {
      lines.push(`${cont} └─ (no agents)`);
    } else {
      phase.groups.forEach((g, gi) => {
        const lastGroup = gi === phase.groups.length - 1;
        const gBranch = lastGroup ? "└─" : "├─";
        const arrow = g.kind === "parallel" ? "⇉" : "→";
        lines.push(`${cont} ${gBranch} ${arrow} ${label(g)}`);
      });
    }
  });
  return lines.join("\n");
}

// ── CLI ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const specPath = args.find((a) => !a.startsWith("--"));
  const fmtIdx = args.indexOf("--format");
  const format = fmtIdx >= 0 ? args[fmtIdx + 1] : "mermaid";
  if (!specPath) {
    process.stderr.write("usage: node src/visualize.ts <spec.json> [--format mermaid|tree]\n");
    process.exit(2);
  }
  const spec = JSON.parse(readFileSync(resolve(specPath), "utf8"));
  const wf = await captureFromSpec(spec);

  if (format === "tree") {
    process.stdout.write(toTree(wf) + "\n");
  } else {
    process.stdout.write("```mermaid\n" + toMermaid(wf) + "\n```\n");
  }
}

// Run as CLI only when invoked directly (not when imported by the library).
// `realpathSync` resolves the global-bin symlink so `dynamic-workflow-visualize`
// also triggers the CLI.
function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  main().catch((err) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
