import type { AgentDefinition, AgentRequest } from "../types.ts";

/**
 * The model backend: what actually executes one agent turn.
 *
 * A real backend (Claude) turns `agent.system` + `req.brief` (+ mounted files)
 * into tool calls and a final reply. A mock backend implements the same contract
 * deterministically, so the whole workflow runs offline for tests and demos.
 */
export interface Backend {
  runAgent(
    agent: AgentDefinition,
    req: AgentRequest,
    ctx: AgentContext,
  ): Promise<StepResultLike>;
}

export interface AgentContext {
  /** Working directory this agent operates in (cwd for spawned workers, root for file tools). */
  workDir: string;
}

export interface StepResultLike {
  ok: boolean;
  reason?: string;
  output?: string;
  data?: unknown;
}
