import type { AgentDefinition, AgentRequest } from "../types.ts";
import type { Backend, StepResultLike, AgentContext } from "./backend.ts";

/**
 * Deterministic, offline backend for tests and demos. It never calls a model:
 * every agent turn succeeds and returns a stub (an empty object when a schema
 * is requested), so a workflow's shape can be exercised with no API key.
 */
export class MockBackend implements Backend {
  async runAgent(_agent: AgentDefinition, req: AgentRequest, _ctx: AgentContext): Promise<StepResultLike> {
    return {
      ok: true,
      output: req.brief,
      data: req.schema ? {} : undefined,
    };
  }
}
