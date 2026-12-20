import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AgentDefinition, AgentRequest } from "../types.ts";
import type { Backend, StepResultLike, AgentContext } from "./backend.ts";

/**
 * Pi coding-agent backend for the dynamic-workflow engine, driven over Pi's
 * RPC mode (JSONL over the child process's stdio). This is the TypeScript port
 * of the reference Python client `acp_pi.py` — same protocol, same lifecycle.
 *
 * Pi's RPC protocol (`pi --mode rpc`):
 *   stdin  : {"id":"...","type":"prompt","message":"..."}       (one JSON per line)
 *   stdout : {"id":"...","type":"response","command":"...","success":true,"data":{...}}
 *            {"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"..."}}
 *            {"type":"agent_settled"}
 *
 * Execution model (mirrors the opencode ACP backend):
 *   one agent = one client = one `pi --mode rpc` process = one session.
 * Each concurrent worker runs in its own process, clients are pooled per agent
 * name and reused across turns, and each turn opens a fresh pi session by
 * default so briefs do not pollute each other.
 */

const DEFAULT_RPC_TIMEOUT_MS = Number(process.env.PI_RPC_TIMEOUT ?? "60") * 1000;
const DEFAULT_ACCEPT_TIMEOUT_MS = Number(process.env.PI_ACCEPT_TIMEOUT ?? "120") * 1000;
const DEFAULT_PROMPT_TIMEOUT_MS = Number(process.env.PI_PROMPT_TIMEOUT ?? "600") * 1000;

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One `pi --mode rpc` child process. Mirrors the public surface of the Python
 * `PiClient` and the local `AcpClient`: start / initialize / newSession /
 * setModel / prompt / cancel / stop.
 */
export class PiClient {
  private readonly bin: string;
  private readonly cwd: string;
  private readonly args: string[];
  private proc?: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private readonly pending = new Map<string, Pending>();
  private buf = "";
  private replyChunks: string[] = [];
  private settled = false;
  private settledResolve: (() => void) | null = null;
  private deadReason?: string;

  constructor(bin: string, cwd: string, args: string[] = []) {
    this.bin = bin;
    this.cwd = cwd;
    this.args = args;
  }

  /** Spawn `pi --mode rpc` and begin reading its stdio. */
  async start(): Promise<void> {
    // `--approve` mirrors opencode's auto-approve (`OPENCODE_PERMISSION`):
    // trust the worker's cwd so project resources load without the interactive
    // trust prompt that RPC mode cannot show. Pi auto-approves tool calls
    // regardless, so no per-tool permission flag is needed.
    const proc = spawn(this.bin, ["--mode", "rpc", "--approve", ...this.args], {
      cwd: this.cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    proc.stderr.resume(); // drain; pi logs go here
    proc.on("exit", (code) => this.failAll(`pi process exited (code ${code ?? "null"})`));
    proc.on("error", (err) => this.failAll(`pi process error: ${err.message}`));

    // Pi RPC has no handshake record; probe with get_state.
    try {
      await this.getState();
    } catch {
      /* non-fatal; the process may still be starting up */
    }
  }

  private onStdout(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let record: any;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleRecord(record);
    }
  }

  private handleRecord(record: any): void {
    const rtype: string = record.type ?? "";

    if (rtype === "response") {
      const id: string | undefined = record.id;
      if (id !== undefined && this.pending.has(id)) {
        const p = this.pending.get(id)!;
        this.pending.delete(id);
        clearTimeout(p.timer);
        if (record.success === false) {
          p.reject(new Error(`${record.command ?? "cmd"} failed: ${record.error ?? "unknown"}`));
        } else {
          p.resolve(record.data ?? {});
        }
      }
      return;
    }

    if (rtype === "message_update") {
      const ev = record.assistantMessageEvent ?? {};
      if (ev.type === "text_delta") {
        const delta: string = ev.delta ?? "";
        if (delta) this.replyChunks.push(delta);
      }
      return;
    }

    if (rtype === "agent_settled") {
      this.signalSettled();
      return;
    }

    // agent_start / agent_end / tool_execution_* / compaction / retry / queue
    // are informational; nothing to do here.
  }

  private write(msg: any): void {
    if (!this.proc) throw new Error("pi process not started");
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  private send(command: Record<string, unknown>, timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS): Promise<any> {
    if (this.deadReason) return Promise.reject(new Error(this.deadReason));
    const id = `pi-${++this.nextId}`;
    const msg = { id, ...command };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`pi request '${command.type ?? "cmd"}' timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write(msg);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private failAll(reason: string): void {
    this.deadReason = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this.pending.clear();
    this.signalSettled(); // unblock any prompt waiting on agent_settled
  }

  private resetSettled(): void {
    this.settled = false;
    this.settledResolve = null;
  }

  private signalSettled(): void {
    this.settled = true;
    const r = this.settledResolve;
    this.settledResolve = null;
    r?.();
  }

  private waitSettled(timeoutMs: number): Promise<void> {
    if (this.settled) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.settledResolve === resolveFn) this.settledResolve = null;
        reject(new Error(`pi timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      const resolveFn = () => {
        clearTimeout(timer);
        resolve();
      };
      this.settledResolve = resolveFn;
    });
  }

  private async getState(): Promise<any> {
    return this.send({ type: "get_state" });
  }

  private async getLastAssistantText(): Promise<string | null> {
    try {
      const data = await this.send({ type: "get_last_assistant_text" }, 30000);
      return typeof data?.text === "string" ? data.text : null;
    } catch {
      return null;
    }
  }

  async initialize(): Promise<void> {
    // Pi RPC has no initialize handshake; just confirm readiness.
    try {
      await this.getState();
    } catch {
      /* probe only */
    }
  }

  async newSession(): Promise<string> {
    await this.send({ type: "new_session" }, 30000);
    const state = await this.getState();
    return state?.sessionId ?? "";
  }

  async setModel(model: string): Promise<void> {
    let provider = "";
    let modelPart = model;
    const slash = model.indexOf("/");
    if (slash >= 0) {
      provider = model.slice(0, slash);
      modelPart = model.slice(slash + 1);
    }
    const cmd: Record<string, unknown> = { type: "set_model", modelId: modelPart };
    if (provider) cmd.provider = provider;
    await this.send(cmd, 30000);
  }

  /** Send one prompt turn and return the accumulated agent text. */
  async prompt(text: string): Promise<string> {
    this.replyChunks = [];
    this.resetSettled();

    let data: any;
    try {
      data = await this.send({ type: "prompt", message: text }, DEFAULT_ACCEPT_TIMEOUT_MS);
    } catch (err) {
      throw err instanceof Error ? err : new Error(String(err));
    }

    const disposition = data?.disposition ?? "started";

    // Extension/slash commands report "handled" and may not emit agent_settled.
    if (disposition === "handled") {
      await new Promise((r) => setTimeout(r, 200));
      return (await this.getLastAssistantText()) ?? this.replyChunks.join("").trim();
    }

    await this.waitSettled(DEFAULT_PROMPT_TIMEOUT_MS);
    return (await this.getLastAssistantText()) ?? this.replyChunks.join("").trim();
  }

  cancel(): void {
    if (this.deadReason) return;
    void this.send({ type: "abort" }, 30000).catch(() => {});
  }

  async stop(): Promise<void> {
    this.failAll("pi client stopped");
    const proc = this.proc;
    if (!proc) return;
    proc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        resolve();
      }, 3000);
      proc.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/** Minimal surface the backend needs; lets tests inject a fake transport. */
export interface PiClientLike {
  start(): Promise<void>;
  initialize(): Promise<void>;
  newSession(): Promise<string>;
  setModel(model: string): Promise<void>;
  prompt(text: string): Promise<string>;
  cancel(): void;
  stop(): Promise<void>;
}

export interface PiBackendOptions {
  /** pi executable (default "pi"). */
  bin?: string;
  /** Extra args appended to `pi --mode rpc` (default none). */
  args?: string[];
  /** Working dir for every client; defaults to the run's working directory. */
  cwd?: string;
  /** Factory for the transport — inject a fake in tests. */
  clientFactory?: (bin: string, cwd: string) => PiClientLike;
  /** How `agent.system` is applied to a session (default "prepend-first"). */
  injectSystem?: "prepend-first" | "every" | "none";
  /**
   * Reuse one pi session across an agent's successive turns (context
   * accumulates). Default false: each turn opens a fresh session.
   */
  reuseSessionAcrossTurns?: boolean;
  /** Map an AgentDefinition.model to the id pi expects (e.g. add a provider prefix). */
  modelMap?: (model: string) => string;
}

interface PooledClient {
  client: PiClientLike;
  model: string;
  hasSession: boolean;
  systemSent: boolean;
}

/**
 * Backend that runs each agent turn through a `pi --mode rpc` client. One
 * client (process + session) per concurrent worker, pooled per agent name and
 * reused across turns; no two concurrent turns ever share a session.
 */
export class PiBackend implements Backend {
  private readonly bin: string;
  private readonly args: string[];
  private readonly cwdOverride?: string;
  private readonly factory: (bin: string, cwd: string) => PiClientLike;
  private readonly injectSystem: "prepend-first" | "every" | "none";
  private readonly reuseSession: boolean;
  private readonly modelMap: (model: string) => string;

  /** Idle persistent clients, keyed by agent name. */
  private readonly idle = new Map<string, PooledClient[]>();
  /** Every client ever created, for close(). */
  private readonly all: PooledClient[] = [];

  constructor(opts: PiBackendOptions = {}) {
    this.bin = opts.bin ?? "pi";
    this.args = opts.args ?? [];
    this.cwdOverride = opts.cwd;
    this.factory = opts.clientFactory ?? ((bin, cwd) => new PiClient(bin, cwd, this.args));
    this.injectSystem = opts.injectSystem ?? "prepend-first";
    this.reuseSession = opts.reuseSessionAcrossTurns ?? false;
    this.modelMap = opts.modelMap ?? ((m) => m);
  }

  async runAgent(agent: AgentDefinition, req: AgentRequest, ctx: AgentContext): Promise<StepResultLike> {
    const cwd = this.cwdOverride ?? ctx.workDir;
    let pooled: PooledClient | undefined;
    try {
      pooled = await this.checkout(agent, cwd);

      // Fresh session per turn unless the caller opted into reuse.
      if (!pooled.hasSession || !this.reuseSession) {
        await pooled.client.newSession();
        await pooled.client.setModel(this.modelMap(agent.model));
        pooled.hasSession = true;
        pooled.systemSent = false;
      }

      let text = req.brief;
      const needSystem =
        this.injectSystem === "every" || (this.injectSystem === "prepend-first" && !pooled.systemSent);
      if (needSystem && agent.system) text = `${agent.system}\n\n${text}`;
      pooled.systemSent = true;
      if (req.schema) {
        text += `\n\nRespond with a single JSON object matching this schema: ${JSON.stringify(req.schema)}.`;
      }

      const output = await pooled.client.prompt(text);
      const data = req.schema ? safeJson(output) : undefined;
      return { ok: true, output, data };
    } catch (err) {
      if (pooled) pooled.client.cancel();
      return { ok: false, reason: errMsg(err) };
    } finally {
      if (pooled) this.checkin(agent, pooled);
    }
  }

  private async checkout(agent: AgentDefinition, cwd: string): Promise<PooledClient> {
    const model = this.modelMap(agent.model);
    const bucket = this.idle.get(agent.name);
    if (bucket) {
      const idx = bucket.findIndex((p) => p.model === model);
      if (idx >= 0) {
        const [p] = bucket.splice(idx, 1);
        return p;
      }
    }
    const client = this.factory(this.bin, cwd);
    await client.start();
    await client.initialize();
    const pooled: PooledClient = { client, model, hasSession: false, systemSent: false };
    this.all.push(pooled);
    return pooled;
  }

  private checkin(agent: AgentDefinition, pooled: PooledClient): void {
    const bucket = this.idle.get(agent.name);
    if (bucket) bucket.push(pooled);
    else this.idle.set(agent.name, [pooled]);
  }

  /** Stop every pi process. Safe to call more than once. */
  async close(): Promise<void> {
    const clients = this.all.splice(0, this.all.length);
    this.idle.clear();
    await Promise.all(clients.map((p) => p.client.stop().catch(() => {})));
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

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
