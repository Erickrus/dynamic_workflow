export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [k: string]: JsonValue };

export interface JsonSchema {
  type?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  [k: string]: unknown;
}

export interface AgentRequest {
  /** Name of a predefined agent (looked up in the agent registry). */
  agent: string;
  /** The task in words, written by the lead agent from the work request. */
  brief: string;
  /** Optional JSON schema that constrains the agent's returned object. */
  schema?: JsonSchema;
}

export interface StepResult {
  ok: boolean;
  /** Present when ok === false: why the agent failed. */
  reason?: string;
  /** Raw text the agent produced. */
  output?: string;
  /** Parsed JSON when a schema was requested (or null on failure). */
  data?: unknown;
}

export interface AgentDefinition {
  name: string;
  model: string;
  /** System prompt (placeholders already filled). */
  system: string;
  /** Enabled file tools (read/write/edit/glob/grep). */
  tools?: string[];
}

export interface Phase {
  title: string;
  detail?: string;
  /** Runs one phase; `previous` is the prior phase's returned value. */
  run: (step: Step, previous?: unknown) => Promise<unknown>;
}

export interface WorkflowDefinition {
  name: string;
  description?: string;
  phases: Phase[];
}

export interface Step {
  agent(req: AgentRequest): Promise<StepResult>;
  parallel<T>(
    items: readonly T[],
    fn: (item: T, index: number) => Promise<StepResult>,
  ): Promise<StepResult[]>;
  workflow(def: WorkflowDefinition): Promise<unknown>;
}

export type RunEvent =
  | { type: "workflow.start"; name: string }
  | { type: "phase.start"; title: string }
  | { type: "phase.end"; title: string }
  | { type: "agent.start"; agent: string; brief: string }
  | { type: "agent.end"; agent: string; ok: boolean; reason?: string }
  | { type: "workflow.end"; result: unknown };

export interface RunOptions {
  /** Max concurrent agent threads (local bound). */
  concurrency?: number;
  onEvent?: (ev: RunEvent) => void;
}
