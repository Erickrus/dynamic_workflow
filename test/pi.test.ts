import { test } from "node:test";
import assert from "node:assert/strict";
import { PiBackend, type PiClientLike } from "../src/backends/pi.ts";
import { Scheduler } from "../src/workflow/scheduler.ts";
import type { AgentDefinition, AgentRequest } from "../src/types.ts";
import type { AgentContext } from "../src/backends/backend.ts";

const CTX: AgentContext = { workDir: "/tmp/mem" };
const AGENT: AgentDefinition = { name: "analyzer", model: "deepseek/deepseek-v4-pro", system: "SYS" };

/**
 * Fake transport mirroring the real PiClient surface. It records calls and
 * throws if a session is asked to run two prompts at once, so the isolation
 * guarantee is actually tested.
 */
class FakePiClient implements PiClientLike {
  static created: FakePiClient[] = [];
  static reset(): void {
    FakePiClient.created = [];
  }

  sessions = 0;
  prompts: string[] = [];
  models: string[] = [];
  stopped = false;
  private active = false;
  private reply: (text: string) => string;

  constructor(reply?: (text: string) => string) {
    this.reply = reply ?? (() => "ok");
    FakePiClient.created.push(this);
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
    if (this.active) throw new Error("pi already running a prompt");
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

function backend(reply?: (t: string) => string): PiBackend {
  FakePiClient.reset();
  return new PiBackend({ clientFactory: () => new FakePiClient(reply) });
}

test("concurrent calls to one agent use distinct sessions", async () => {
  const be = backend();
  const sched = new Scheduler({ concurrency: 20 });
  const items = Array.from({ length: 20 }, (_, i) => i);

  const results = await sched.parallel(items, (i) =>
    be.runAgent(AGENT, { agent: "analyzer", brief: `brief ${i}` }, CTX),
  );

  assert.equal(results.filter((r) => r.ok).length, 20);
  assert.equal(FakePiClient.created.length, 20);
  for (const c of FakePiClient.created) assert.equal(c.prompts.length, 1);
  await be.close();
});

test("a lane's successive turns reuse its one client", async () => {
  const be = backend();
  for (let i = 0; i < 5; i++) {
    const res = await be.runAgent(AGENT, { agent: "analyzer", brief: `brief ${i}` }, CTX);
    assert.equal(res.ok, true);
  }
  assert.equal(FakePiClient.created.length, 1);
  assert.equal(FakePiClient.created[0].prompts.length, 5);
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
  const sent = FakePiClient.created[0].prompts[0];
  assert.match(sent, /Respond with a single JSON object matching this schema/);
  await be.close();
});

test("agent.system is prepended on the first prompt", async () => {
  const be = backend();
  await be.runAgent(AGENT, { agent: "analyzer", brief: "do the thing" }, CTX);
  const sent = FakePiClient.created[0].prompts[0];
  assert.ok(sent.startsWith("SYS\n\n"), "system prompt should lead the brief");
  await be.close();
});

test("model is bound on the session via setModel", async () => {
  const be = backend();
  await be.runAgent(AGENT, { agent: "analyzer", brief: "x" }, CTX);
  assert.deepEqual(FakePiClient.created[0].models, ["deepseek/deepseek-v4-pro"]);
  await be.close();
});

test("modelMap rewrites the model id", async () => {
  FakePiClient.reset();
  const be = new PiBackend({
    clientFactory: () => new FakePiClient(),
    modelMap: (m) => `deepseek/${m}`,
  });
  await be.runAgent(AGENT, { agent: "analyzer", brief: "x" }, CTX);
  assert.deepEqual(FakePiClient.created[0].models, ["deepseek/deepseek/deepseek-v4-pro"]);
  await be.close();
});

test("a prompt error becomes { ok:false, reason } without throwing", async () => {
  FakePiClient.reset();
  const be = new PiBackend({
    clientFactory: () =>
      new FakePiClient(() => {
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
  assert.ok(FakePiClient.created.length >= 2);
  for (const c of FakePiClient.created) assert.equal(c.stopped, true);
});

test("reuseSessionAcrossTurns keeps one session across turns", async () => {
  FakePiClient.reset();
  const be = new PiBackend({ clientFactory: () => new FakePiClient(), reuseSessionAcrossTurns: true });
  for (let i = 0; i < 3; i++) {
    await be.runAgent(AGENT, { agent: "analyzer", brief: `b${i}` }, CTX);
  }
  const c = FakePiClient.created[0];
  assert.equal(c.sessions, 1);
  assert.equal(c.prompts.length, 3);
  assert.ok(c.prompts[0].startsWith("SYS\n\n"));
  assert.ok(!c.prompts[1].startsWith("SYS\n\n"));
  await be.close();
});
