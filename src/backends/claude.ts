import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentDefinition, AgentRequest, JsonSchema } from "../types.ts";
import type { Backend, StepResultLike, AgentContext } from "./backend.ts";
import { glob, grep, ensureInside } from "../agents/tools.ts";

/**
 * Real Claude backend over the Messages API. Optional: requires
 * `@anthropic-ai/sdk` and an ANTHROPIC_API_KEY. The default backend is the
 * mock, so the project runs offline; select this backend to run agents with a
 * real model.
 *
 * It runs a tool-use loop: the agent can read/write/edit/glob/grep the working
 * directory (no shell, no network), then returns its final text, parsed as
 * JSON when a schema is requested.
 */
export class ClaudeBackend implements Backend {
  private readonly client?: unknown;
  constructor(client?: unknown) {
    this.client = client;
  }

  private async sdk(): Promise<any> {
    if (this.client) return this.client;
    const mod = await import("@anthropic-ai/sdk");
    return new mod.Anthropic();
  }

  async runAgent(agent: AgentDefinition, req: AgentRequest, ctx: AgentContext): Promise<StepResultLike> {
    const sdk = await this.sdk();
    const tools = buildTools(ctx.workDir);

    const messages: any[] = [];
    // Any file path the agent needs lives inside the brief; the agent reads it
    // via the `read` tool. (The official DSL has no separate `input` field.)
    messages.push({ role: "user", content: req.brief });

    let system = agent.system;
    if (req.schema) {
      system += `\n\nRespond with a single JSON object matching this schema: ${JSON.stringify(req.schema)}.`;
    }

    for (let turn = 0; turn < 32; turn++) {
      const resp = await sdk.messages.create({
        model: agent.model,
        max_tokens: 4096,
        system,
        tools,
        messages,
      });

      const toolUses = resp.content.filter((b: any) => b.type === "tool_use");
      const text = resp.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");

      messages.push({ role: "assistant", content: resp.content });

      if (resp.stop_reason === "tool_use" && toolUses.length > 0) {
        for (const tu of toolUses) {
          const result = applyTool(tu.name, tu.input ?? {}, ctx.workDir);
          messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: tu.id, content: result }] });
        }
        continue;
      }

      const data = req.schema ? safeJson(text) : undefined;
      return { ok: true, output: text, data };
    }

    return { ok: false, reason: "tool loop exceeded 32 turns" };
  }
}

function buildTools(root: string): any[] {
  return [
    toolDef("read", "Read a file in the working directory.", { path: { type: "string", description: "Path relative to the working directory" } }),
    toolDef("write", "Write a file in the working directory.", { path: { type: "string" }, content: { type: "string" } }),
    toolDef("edit", "Edit a file by replacing a string.", { path: { type: "string" }, old: { type: "string" }, new: { type: "string" } }),
    toolDef("glob", "List files matching a glob pattern.", { pattern: { type: "string" } }),
    toolDef("grep", "Search files for a regex.", { pattern: { type: "string" } }),
  ];
}

function toolDef(name: string, description: string, input_schema: any): any {
  return { name, description, input_schema: { type: "object", properties: input_schema } };
}

function applyTool(name: string, input: any, root: string): string {
  try {
    switch (name) {
      case "read":
        return readFileSync(ensureInside(root, input.path), "utf8");
      case "write": {
        const abs = ensureInside(root, input.path);
        mkdirSync(dirname(abs), { recursive: true });
        writeFileSync(abs, input.content);
        return `wrote ${input.path}`;
      }
      case "edit": {
        const abs = ensureInside(root, input.path);
        const text = readFileSync(abs, "utf8");
        if (!text.includes(input.old)) return `error: old string not found in ${input.path}`;
        writeFileSync(abs, text.replace(input.old, input.new));
        return `edited ${input.path}`;
      }
      case "glob":
        return JSON.stringify(glob(root, input.pattern));
      case "grep":
        return JSON.stringify(grep(root, input.pattern));
      default:
        return `error: unknown tool ${name}`;
    }
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : err}`;
  }
}

function safeJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const m = /{[\s\S]*}/.exec(trimmed);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}
