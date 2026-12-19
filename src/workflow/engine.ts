import type {
  AgentDefinition,
  AgentRequest,
  RunEvent,
  RunOptions,
  Step,
  StepResult,
  WorkflowDefinition,
} from "../types.ts";
import type { Backend } from "../backends/backend.ts";
import { Scheduler } from "./scheduler.ts";

export interface EngineOptions extends RunOptions {
  /** Predefined agents, keyed by name. */
  agents: Record<string, AgentDefinition>;
  backend: Backend;
  /** Resolved working directory agents operate in. */
  workDir: string;
}

/**
 * Executes a workflow definition: phases run in order, each receiving the
 * previous phase's return value, all sharing one scheduler so the concurrency
 * cap holds across the whole run.
 */
export function runWorkflow(def: WorkflowDefinition, opts: EngineOptions): Promise<unknown> {
  const scheduler = new Scheduler(opts);
  const emit = (ev: RunEvent): void => scheduler.emit(ev);
  const runAgent = makeRunAgent(opts.agents, opts.backend, opts.workDir, emit);
  const step = makeStep(runAgent, scheduler);
  return runPhases(def, step, emit);
}

/** Builds a `step` DSL object bound to a scheduler and agent registry. */
export function createStep(opts: EngineOptions): Step {
  const scheduler = new Scheduler(opts);
  const emit = (ev: RunEvent): void => scheduler.emit(ev);
  const runAgent = makeRunAgent(opts.agents, opts.backend, opts.workDir, emit);
  return makeStep(runAgent, scheduler);
}

function makeRunAgent(
  agents: Record<string, AgentDefinition>,
  backend: Backend,
  workDir: string,
  emit: (ev: RunEvent) => void,
): (req: AgentRequest) => Promise<StepResult> {
  return async (req: AgentRequest): Promise<StepResult> => {
    const agent = agents[req.agent];
    emit({ type: "agent.start", agent: req.agent, brief: req.brief });
    if (!agent) {
      const reason = `unknown agent '${req.agent}'`;
      emit({ type: "agent.end", agent: req.agent, ok: false, reason });
      return { ok: false, reason };
    }
    try {
      const res = await backend.runAgent(agent, req, { workDir });
      const result: StepResult = { ok: res.ok, reason: res.reason, output: res.output, data: res.data };
      emit({ type: "agent.end", agent: req.agent, ok: result.ok, reason: result.reason });
      return result;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      emit({ type: "agent.end", agent: req.agent, ok: false, reason });
      return { ok: false, reason };
    }
  };
}

function makeStep(
  runAgent: (req: AgentRequest) => Promise<StepResult>,
  scheduler: Scheduler,
): Step {
  const step: Step = {
    agent: runAgent,
    parallel: (items, fn) => scheduler.parallel(items, fn),
    workflow: (def) => runPhases(def, step, (ev) => scheduler.emit(ev)),
  };
  return step;
}

async function runPhases(
  def: WorkflowDefinition,
  step: Step,
  emit: (ev: RunEvent) => void,
): Promise<unknown> {
  emit({ type: "workflow.start", name: def.name });
  let previous: unknown;
  for (const phase of def.phases) {
    emit({ type: "phase.start", title: phase.title });
    try {
      previous = await phase.run(step, previous);
    } catch (err) {
      emit({ type: "phase.end", title: phase.title });
      throw err;
    }
    emit({ type: "phase.end", title: phase.title });
  }
  emit({ type: "workflow.end", result: previous });
  return previous;
}
