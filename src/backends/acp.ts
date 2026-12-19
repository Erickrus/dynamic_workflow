import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createServer } from "node:net";
import type { AgentDefinition, AgentRequest } from "../types.ts";
import type { Backend, StepResultLike, AgentContext } from "./backend.ts";

/**
 * opencode backend for the dynamic-workflow engine, driven over ACP
 * (Agent Client Protocol: JSON-RPC over the child process's stdio, plus an
 * HTTP/SSE side channel). This is the port of the reference Python client
 * `chat/acp_client.py` — same protocol, translated to TypeScript so the whole
 * library stays in one language.
 *
 * Execution model (per the project's decision):
 *   one agent = one client = one `opencode acp` process = one session.
 * Each concurrent worker runs in its own process with its own session, so two
 * briefs never share a conversation and opencode's "session already has an
 * active prompt" (-32603) cannot occur. Clients are pooled per agent name and
 * reused across turns (lifecycle managed; closed only on `backend.close()`).
 * By default each turn opens a fresh opencode session so context does not leak
 * between successive briefs; set `reuseSessionAcrossTurns` to keep one session
 * chatting across an agent's turns.
 */

const DEFAULT_RPC_TIMEOUT_MS = Number(process.env.ACP_RPC_TIMEOUT ?? "60") * 1000;
const DEFAULT_PROMPT_TIMEOUT_MS = Number(process.env.ACP_PROMPT_TIMEOUT ?? "1800") * 1000;

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One `opencode acp` child process with exactly one active session. Mirrors the
 * public surface of the Python `ACPClient`: start / initialize / newSession /
 * setModel / prompt / cancel / stop.
 */
export class AcpClient {
  private readonly bin: string;
  private readonly cwd: string;
  private proc?: ChildProcessWithoutNullStreams;
  private httpBase = "";
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();
  private buf = "";
  private sessionId = "";
  private replyText = "";
  private sseAbort?: AbortController;
  private deadReason?: string;

  constructor(bin: string, cwd: string) {
    this.bin = bin;
    this.cwd = cwd;
  }

  /** Spawn the process and begin reading its stdio. */
  async start(): Promise<void> {
    const port = await freePort();
    this.httpBase = `http://127.0.0.1:${port}`;
    const env = { ...process.env, OPENCODE_PERMISSION: JSON.stringify({ bash: "allow", edit: "allow" }) };
    const proc = spawn(this.bin, ["acp", "--cwd", this.cwd, "--port", String(port)], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    proc.stderr.resume(); // drain; opencode logs go here
    proc.on("exit", (code) => this.failAll(`opencode process exited (code ${code ?? "null"})`));
    proc.on("error", (err) => this.failAll(`opencode process error: ${err.message}`));

    this.startSse();
  }

  private onStdout(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: any): void {
    // A response to one of our requests.
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`ACP error ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result);
      return;
    }

    const method: string = msg.method ?? "";
    const params = msg.params ?? {};

    if (method === "session/update") {
      this.handleSessionUpdate(params.update ?? params);
      if (msg.id !== undefined) this.respond(msg.id, {});
      return;
    }
    if (method === "session/request_permission") {
      const optionId = pickAllowOption(params.options ?? []);
      if (msg.id !== undefined) this.respond(msg.id, { outcome: { outcome: "selected", optionId } });
      return;
    }
    if (method === "fs/read_text_file") {
      this.bridgeRead(msg.id, params);
      return;
    }
    if (method === "fs/write_text_file") {
      this.bridgeWrite(msg.id, params);
      return;
    }
    if (msg.id !== undefined && method) {
      this.respond(msg.id, null, { code: -32601, message: `Method not found: ${method}` });
    }
  }

  private handleSessionUpdate(update: any): void {
    const type = update.sessionUpdate ?? "";
    if (type === "agent_message_chunk") {
      const text = update.content?.text ?? "";
      if (text) this.replyText += text;
    }
    // thought / tool_call / tool_call_update are not needed for the final reply.
  }

  private bridgeRead(id: number | undefined, params: any): void {
    const path = params.path ?? params.filePath ?? "";
    try {
      const content = readFileSync(path, "utf8");
      if (id !== undefined) this.respond(id, { content });
    } catch (err) {
      if (id !== undefined) this.respond(id, null, { code: -32603, message: errMsg(err) });
    }
  }

  private bridgeWrite(id: number | undefined, params: any): void {
    const path = params.path ?? params.filePath ?? "";
    try {
      const dir = dirname(path);
      if (dir) mkdirSync(dir, { recursive: true });
      writeFileSync(path, params.content ?? "");
      if (id !== undefined) this.respond(id, {});
    } catch (err) {
      if (id !== undefined) this.respond(id, null, { code: -32603, message: errMsg(err) });
    }
  }

  private respond(id: number, result: unknown, error?: { code: number; message: string }): void {
    const msg: any = { jsonrpc: "2.0", id };
    if (error) msg.error = error;
    else msg.result = result;
    this.write(msg);
  }

  private write(msg: any): void {
    if (!this.proc) throw new Error("opencode process not started");
    this.proc.stdin.write(JSON.stringify(msg) + "\n");
  }

  private send(method: string, params: unknown, opts?: { notification?: boolean; timeoutMs?: number }): Promise<any> {
    if (this.deadReason) return Promise.reject(new Error(this.deadReason));
    const msg: any = { jsonrpc: "2.0", method, params };
    if (opts?.notification) {
      this.write(msg);
      return Promise.resolve(undefined);
    }
    const id = ++this.nextId;
    msg.id = id;
    const timeoutMs = opts?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP request '${method}' timed out after ${Math.round(timeoutMs / 1000)}s`));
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
  }

  private startSse(): void {
    // Auto-reject interactive questions (no terminal to answer them).
    this.sseAbort = new AbortController();
    const url = `${this.httpBase}/global/event`;
    void (async () => {
      try {
        const resp = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: this.sseAbort!.signal,
        });
        if (!resp.body) return;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let sseBuf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = sseBuf.indexOf("\n\n")) >= 0) {
            const frame = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            this.onSseFrame(frame);
          }
        }
      } catch {
        /* aborted on stop(), or server gone — nothing to do */
      }
    })();
  }

  private onSseFrame(frame: string): void {
    let eventType = "";
    const dataLines: string[] = [];
    for (const raw of frame.split("\n")) {
      const line = raw.replace(/\r$/, "");
      if (line.startsWith("event:")) eventType = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (eventType !== "question.v2.asked" || dataLines.length === 0) return;
    let data: any;
    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    const request = data.properties?.request ?? data.request ?? data.properties ?? data;
    const requestId = request?.id;
    if (!requestId) return;
    void fetch(`${this.httpBase}/question/${requestId}/reject`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    }).catch(() => {});
  }

  async initialize(): Promise<void> {
    await this.send("initialize", { protocolVersion: 1 });
  }

  async newSession(): Promise<string> {
    const result = await this.send("session/new", { cwd: this.cwd, mcpServers: [] });
    this.sessionId = result?.sessionId ?? "";
    return this.sessionId;
  }

  async setModel(model: string): Promise<void> {
    try {
      await this.send("session/set_config_option", {
        sessionId: this.sessionId,
        configId: "model",
        value: model,
      });
    } catch {
      /* model may already be the provider default */
    }
  }

  /** Send one prompt turn and return the accumulated agent text. */
  async prompt(text: string): Promise<string> {
    this.replyText = "";
    await this.send(
      "session/prompt",
      { sessionId: this.sessionId, prompt: [{ type: "text", text }] },
      { timeoutMs: DEFAULT_PROMPT_TIMEOUT_MS },
    );
    return this.replyText;
  }

  cancel(): void {
    if (!this.sessionId || this.deadReason) return;
    try {
      void this.send("session/cancel", { sessionId: this.sessionId }, { notification: true });
    } catch {
      /* best effort */
    }
  }

  async stop(): Promise<void> {
    this.sseAbort?.abort();
    this.failAll("opencode client stopped");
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
export interface AcpClientLike {
  start(): Promise<void>;
  initialize(): Promise<void>;
  newSession(): Promise<string>;
  setModel(model: string): Promise<void>;
  prompt(text: string): Promise<string>;
  cancel(): void;
  stop(): Promise<void>;
}

export interface AcpBackendOptions {
  /** opencode executable (default "opencode"). */
  bin?: string;
  /** Working dir for every client; defaults to the run's working directory. */
  cwd?: string;
  /** Factory for the transport — inject a fake in tests. */
  clientFactory?: (bin: string, cwd: string) => AcpClientLike;
  /** How `agent.system` is applied to a session (default "prepend-first"). */
  injectSystem?: "prepend-first" | "every" | "none";
  /**
   * Reuse one opencode session across an agent's successive turns (context
   * accumulates). Default false: each turn opens a fresh session so briefs do
   * not pollute each other.
   */
  reuseSessionAcrossTurns?: boolean;
  /** Map an AgentDefinition.model to the id opencode expects (e.g. add a provider prefix). */
  modelMap?: (model: string) => string;
}

interface PooledClient {
  client: AcpClientLike;
  model: string;
  hasSession: boolean;
  systemSent: boolean;
}

/**
 * Backend that runs each agent turn through an `opencode acp` client. One
 * client (process + session) per concurrent worker, pooled per agent name and
 * reused across turns; no two concurrent turns ever share a session.
 */
export class AcpBackend implements Backend {
  private readonly bin: string;
  private readonly cwdOverride?: string;
  private readonly factory: (bin: string, cwd: string) => AcpClientLike;
  private readonly injectSystem: "prepend-first" | "every" | "none";
  private readonly reuseSession: boolean;
  private readonly modelMap: (model: string) => string;

  /** Idle persistent clients, keyed by agent name. */
  private readonly idle = new Map<string, PooledClient[]>();
  /** Every client ever created, for close(). */
  private readonly all: PooledClient[] = [];

  constructor(opts: AcpBackendOptions = {}) {
    this.bin = opts.bin ?? "opencode";
    this.cwdOverride = opts.cwd;
    this.factory = opts.clientFactory ?? ((bin, cwd) => new AcpClient(bin, cwd));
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

  /** Stop every opencode process. Safe to call more than once. */
  async close(): Promise<void> {
    const clients = this.all.splice(0, this.all.length);
    this.idle.clear();
    await Promise.all(clients.map((p) => p.client.stop().catch(() => {})));
  }
}

function pickAllowOption(options: Array<{ optionId?: string }>): string {
  const ids = options.map((o) => o.optionId).filter((x): x is string => !!x);
  for (const pref of ["allow_always", "always", "allow", "once", "allow_once", "yes"]) {
    if (ids.includes(pref)) return pref;
  }
  for (const id of ids) {
    if (!["reject", "no", "deny", "cancel"].includes(id)) return id;
  }
  return ids[0] ?? "once";
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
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
