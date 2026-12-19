import { test } from "node:test";
import assert from "node:assert/strict";
import { AcpBackend, type AcpClientLike } from "../src/backends/acp.ts";
import { Scheduler } from "../src/workflow/scheduler.ts";
import type { AgentDefinition, AgentRequest } from "../src/types.ts";
import type { AgentContext } from "../src/backends/backend.ts";

const CTX: AgentContext = { workDir: "/tmp/mem" };
const AGENT: AgentDefinition = { name: "analyzer", model: "claude-haiku-5-5", system: "SYS" };

/**
 * Fake transport mirroring the real AcpClient surface. It records calls and
 * throws if a session is asked to run two prompts at once (opencode's -32603),
 * so the isolation guarantee is actually tested.
 */
class FakeAcpClient implements AcpClientLike {
  static created: FakeAcpClient[] = [];
  static reset(): void {
    FakeAcpClient.created = [];
  }

  sessions = 0;
  prompts: string[] = [];
  models: string[] = [];
  stopped = false;
  private active = false;
  private reply: (text: string) => string;

  constructor(reply?: (text: string) => string) {
    this.reply = reply ?? (() => "ok");
    FakeAcpClient.created.push(this);
  }

  async start(): Promise<void> {}
  async initialize(): Promise<void> {}
  async newSession(): Promise<string> {
    this.sessions++;
    return `s${this.sessions}`;
  }
  async setModel(model: string): Promise<void> {
    this.models.push(model);
  }
  async prompt(text: string): Promise<string> {
    if (this.active) throw new Error("ACP error -32603: Session already has an active ACP prompt");
    this.active = true;
    this.prompts.push(text);
    await new Promise((r) => setTimeout(r, 5));
    this.active = false;
    return this.reply(text);
  }
  cancel(): void {}
  async stop(): Promise<void> {
    this.stopped = true;
  }
}

function backend(reply?: (t: string) => string): AcpBackend {
  FakeAcpClient.reset();
  return new AcpBackend({ clientFactory: () => new FakeAcpClient(reply) });
}

test("concurrent calls to one agent use distinct sessions (no -32603)", async () => {
  const be = backend();
  const sched = new Scheduler({ concurrency: 20 });
  const items = Array.from({ length: 20 }, (_, i) => i);

  const results = await sched.parallel(items, (i) =>
    be.runAgent(AGENT, { agent: "analyzer", brief: `brief ${i}` }, CTX),
  );

  assert.equal(results.filter((r) => r.ok).length, 20);
  // 20 concurrent lanes => 20 distinct clients, each prompted exactly once.
  assert.equal(FakeAcpClient.created.length, 20);
  for (const c of FakeAcpClient.created) assert.equal(c.prompts.length, 1);
  await be.close();
});

test("a lane's successive turns reuse its one client", async () => {
  const be = backend();
  for (let i = 0; i < 5; i++) {
    const res = await be.runAgent(AGENT, { agent: "analyzer", brief: `brief ${i}` }, CTX);
    assert.equal(res.ok, true);
  }
  // Serial calls free the client between turns, so one client serves all five.
  assert.equal(FakeAcpClient.created.length, 1);
  assert.equal(FakeAcpClient.created[0].prompts.length, 5);
  await be.close();
});

test("schema instruction is appended and JSON parsed into data", async () => {
  const be = backend(() => '{"index_entries":3,"changes":[]}');
  const req: AgentRequest = {
    agent: "organizer",
    brief: "tidy",
    schema: { type: "object", properties: { index_entries: { type: "integer" } } },
  };
  const res = await be.runAgent({ ...AGENT, name: "organizer" }, req, CTX);

  assert.deepEqual(res.data, { index_entries: 3, changes: [] });
  const sent = FakeAcpClient.created[0].prompts[0];
  assert.match(sent, /Respond with a single JSON object matching this schema/);
  await be.close();
});

test("agent.system is prepended on the first prompt", async () => {
  const be = backend();
  await be.runAgent(AGENT, { agent: "analyzer", brief: "do the thing" }, CTX);
  const sent = FakeAcpClient.created[0].prompts[0];
  assert.ok(sent.startsWith("SYS\n\n"), "system prompt should lead the brief");
  await be.close();
});

test("model is bound on the session via setModel", async () => {
  const be = backend();
  await be.runAgent(AGENT, { agent: "analyzer", brief: "x" }, CTX);
  assert.deepEqual(FakeAcpClient.created[0].models, ["claude-haiku-5-5"]);
  await be.close();
});

test("modelMap rewrites the model id", async () => {
  FakeAcpClient.reset();
  const be = new AcpBackend({
    clientFactory: () => new FakeAcpClient(),
    modelMap: (m) => `anthropic/${m}`,
  });
  await be.runAgent(AGENT, { agent: "analyzer", brief: "x" }, CTX);
  assert.deepEqual(FakeAcpClient.created[0].models, ["anthropic/claude-haiku-5-5"]);
  await be.close();
});

test("a prompt error becomes { ok:false, reason } without throwing", async () => {
  FakeAcpClient.reset();
  const be = new AcpBackend({
    clientFactory: () =>
      new FakeAcpClient(() => {
        throw new Error("boom");
      }),
  });
  const res = await be.runAgent(AGENT, { agent: "analyzer", brief: "x" }, CTX);
  assert.equal(res.ok, false);
  assert.match(res.reason ?? "", /boom/);
  await be.close();
});

test("close() stops every client", async () => {
  const be = backend();
  await be.runAgent(AGENT, { agent: "analyzer", brief: "a" }, CTX);
  await be.runAgent({ ...AGENT, name: "organizer" }, { agent: "organizer", brief: "b" }, CTX);
  await be.close();
  assert.ok(FakeAcpClient.created.length >= 2);
  for (const c of FakeAcpClient.created) assert.equal(c.stopped, true);
});

test("reuseSessionAcrossTurns keeps one session across turns", async () => {
  FakeAcpClient.reset();
  const be = new AcpBackend({ clientFactory: () => new FakeAcpClient(), reuseSessionAcrossTurns: true });
  for (let i = 0; i < 3; i++) {
    await be.runAgent(AGENT, { agent: "analyzer", brief: `b${i}` }, CTX);
  }
  const c = FakeAcpClient.created[0];
  assert.equal(c.sessions, 1); // one session, reused
  assert.equal(c.prompts.length, 3);
  // system prepended only on the first turn
  assert.ok(c.prompts[0].startsWith("SYS\n\n"));
  assert.ok(!c.prompts[1].startsWith("SYS\n\n"));
  await be.close();
});
