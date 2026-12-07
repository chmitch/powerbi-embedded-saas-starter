import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ClientSecretCredential } from "@azure/identity";
import { PlatformAgent } from "../src/platform-agent.js";
import { config } from "../src/config.js";
import type { Repository } from "../src/repository.js";
import type { AzureServices } from "../src/azure.js";
import type { PlatformAnalytics } from "../src/platform-analytics.js";
import type { Executor, Params } from "../src/db.js";
import type { User } from "../src/domain.js";
import { AppError } from "../src/errors.js";

function fixture(context: TestContext) {
  const actor = { Id: randomUUID(), TenantId: null, DirectoryId: randomUUID(), ObjectId: randomUUID(),
    IsPlatformAdmin: true, IsTenantAdmin: false } as User;
  const pins = { ...config, DirectoryTenantId: randomUUID(), PlatformDataAgentId: randomUUID(),
    PlatformAgentWorkspaceId: randomUUID(), PlatformAgentClientId: randomUUID(), PlatformAgentObjectId: randomUUID(),
    PlatformAgentSecretName: "platform-agent-only", PlatformAnalyticsReaderGroupId: randomUUID(),
    PlatformAnalyticsReaderGroupName: "platform-only", AnalyticsEndpointId: randomUUID(),
    AnalyticsSqlServer: "fixture.datawarehouse.fabric.microsoft.com", AnalyticsSqlDatabase: "fixture" };
  const snapshot = { snapshotId: randomUUID(), computedAt: new Date().toISOString(), from: "2026-01-01", through: "2026-12-31", tenantRows: 2, dailyRows: 4 };
  const conversations = new Map<string, Record<string, unknown>>(), messages = new Map<string, Record<string, unknown>>();
  const state = { actor, reused: false, replicated: true, snapshots: 0, credentialReads: 0,
    snapshotId: snapshot.snapshotId, calls: [] as string[], answer: async () => "Fleet aggregate answer." };
  const query = async <T>(text: string, p: Params = {}): Promise<T[]> => {
    let rows: unknown[] = [];
    if (text.includes("FROM app.Users")) rows = [state.actor];
    else if (text.includes("app.AnalyticsPrincipalTenants")) rows = state.reused ? [{ Id: randomUUID() }] : [];
    else if (text.startsWith("SELECT SnapshotId FROM app.PlatformAgentSnapshot")) rows = [{ SnapshotId: state.snapshotId }];
    else if (text.includes("INSERT app.PlatformAgentConversations")) conversations.set(String(p.id), {
      Id: p.id, UserId: p.userId, ClientId: p.clientId, ObjectId: p.objectId, SecretName: p.secretName, ContextHash: p.contextHash,
      AgentId: p.agentId, WorkspaceId: p.workspaceId, EndpointId: p.endpointId, ExpiresAt: new Date(Date.now() + 3_600_000) });
    else if (text.includes("SELECT * FROM app.PlatformAgentConversations")) rows = conversations.has(String(p.id)) ? [conversations.get(String(p.id))] : [];
    else if (text.startsWith("DELETE app.PlatformAgentConversations")) {
      if (conversations.get(String(p.id))?.UserId === p.userId) {
        conversations.delete(String(p.id));
        for (const [id, message] of messages) if (message.ConversationId === p.id) messages.delete(id);
      }
    } else if (text.includes("SELECT * FROM app.PlatformAgentMessages")) rows = messages.has(String(p.id)) ? [messages.get(String(p.id))] : [];
    else if (text.includes("SELECT TOP(3)")) rows = [...messages.values()].filter(m => m.ConversationId === p.id && m.Status === "Succeeded").slice(-3).reverse();
    else if (text.includes("SELECT COUNT(*)")) rows = [{ count: [...messages.values()].filter(m => m.ConversationId === p.id).length }];
    else if (text.startsWith("SELECT m.Id")) rows = [...messages.values()].filter(m => m.Status === "Pending");
    else if (text.startsWith("INSERT app.PlatformAgentMessages")) messages.set(String(p.id), {
      Id: p.id, ConversationId: p.conversationId, Question: p.question, SnapshotAt: p.snapshotAt, Status: "Pending", Answer: null });
    else if (text.startsWith("UPDATE app.PlatformAgentMessages")) {
      const message = messages.get(String(p.id));
      if (message && text.includes("OUTPUT") && message.Status === "Pending" && conversations.has(String(p.conversationId))) {
        message.Answer = p.answer; message.Status = "Succeeded"; rows = [{ Id: p.id }];
      } else if (message && !text.includes("OUTPUT")) { message.Status = "Failed"; message.Answer = null; }
    } else assert.ok(text.startsWith("DELETE TOP") || text.startsWith("UPDATE m"), text);
    return rows as T[];
  };
  const repo = { db: { read: query, query, transaction: async <T>(work: (tx: Executor) => Promise<T>) => work({ query }) },
    audit: async () => [] } as unknown as Repository;
  const azure = { config: pins, secret: async (name: string) => {
    assert.equal(name, pins.PlatformAgentSecretName); state.credentialReads++; return "test-only-secret";
  }, runtime: { getToken: () => assert.fail("No shared managed-identity fallback") } } as unknown as AzureServices;
  context.mock.method(ClientSecretCredential.prototype, "getToken", async scope => {
    assert.equal(scope, "https://api.fabric.microsoft.com/.default");
    return { token: "dedicated-platform-token", expiresOnTimestamp: Date.now() + 60_000 };
  });
  const analytics = { verify: async () => {
    if (!state.replicated) throw new AppError(503, "PlatformSnapshotPending", "Not replicated");
  } } as PlatformAnalytics;
  const service = new PlatformAgent(repo, azure, analytics, async (workspace, agent, token, prompt) => {
    assert.equal(workspace, pins.PlatformAgentWorkspaceId); assert.equal(agent, pins.PlatformDataAgentId);
    assert.equal(token, "dedicated-platform-token"); state.calls.push(prompt); return state.answer();
  }, async () => { state.snapshots++; return snapshot; });
  const input = { conversationId: randomUUID(), requestId: randomUUID(), question: "Which tenants have failed requests?" };
  return { service, state, actor, pins, conversations, messages, input };
}

it("uses the dedicated platform principal, UTC daily grounding and isolated bounded server history without replaying successful requests", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: new Date("2028-03-01T12:00:00Z").getTime() });
  const f = fixture(context);
  await f.service.send(f.actor, f.input);
  assert.equal(f.state.credentialReads, 1);
  assert.match(f.state.calls[0]!, /platform_analytics/);
  assert.match(f.state.calls[0]!, /inclusive dates 2028-02-24 through 2028-03-01/);
  assert.match(f.state.calls[0]!, /2028-02-01 through 2028-03-01/);
  assert.match(f.state.calls[0]!, /No tenant user\/report identities/);
  assert.match(f.state.calls[0]!, /Omitted tenant-days have zero activity/);
  await f.service.send(f.actor, { ...f.input, requestId: randomUUID(), question: "What about last month?" });
  assert.match(f.state.calls[1]!, /Which tenants have failed requests/);
  assert.equal((await f.service.send(f.actor, f.input)).answer, "Fleet aggregate answer.");
  assert.equal(f.state.calls.length, 2);
  await assert.rejects(f.service.send(f.actor, { ...f.input, question: "Changed" }), { code: "RequestIdConflict" });
});

it("rejects tenant-only users, revoked identities, tenant-principal reuse and browser overrides before any credential or snapshot", async context => {
  const f = fixture(context);
  await assert.rejects(f.service.send({ ...f.actor, IsPlatformAdmin: false, IsTenantAdmin: true }, f.input), { code: "PlatformAdminRequired" });
  f.state.actor = { ...f.actor, ObjectId: randomUUID() };
  await assert.rejects(f.service.send(f.actor, f.input), { code: "PlatformAdminRequired" });
  f.state.actor = f.actor;
  for (const extra of [{ history: [] }, { tenantId: randomUUID() }, { endpoint: "https://attacker.test" }, { clientId: randomUUID() }]) {
    await assert.rejects(f.service.send(f.actor, { ...f.input, ...extra }));
  }
  f.state.reused = true;
  await assert.rejects(f.service.send(f.actor, f.input), { code: "PlatformAnalyticsBoundaryInvalid" });
  assert.equal(f.state.credentialReads, 0); assert.equal(f.state.snapshots, 0);
});

it("waits for replication before accepting a request and permits the same-key retry only when it was never submitted", async context => {
  const f = fixture(context); f.state.replicated = false;
  await assert.rejects(f.service.send(f.actor, f.input), { code: "PlatformSnapshotPending" });
  assert.equal(f.messages.size, 0); assert.equal(f.state.calls.length, 0);
  f.state.replicated = true;
  await f.service.send(f.actor, f.input);
  assert.equal(f.state.calls.length, 1);
});

it("keeps conversations private, expires cached answers and binds even cached answers to source/credential configuration", async context => {
  const f = fixture(context);
  await f.service.send(f.actor, f.input);
  const other = { ...f.actor, Id: randomUUID() }; f.state.actor = other;
  await assert.rejects(f.service.send(other, f.input), { code: "NotFound" });
  await f.service.clear(other, f.input.conversationId); assert.equal(f.conversations.size, 1);
  f.state.actor = f.actor;
  f.pins.AnalyticsSqlDatabase = "changed";
  await assert.rejects(f.service.send(f.actor, f.input), { code: "AgentContextChanged" });
  f.pins.AnalyticsSqlDatabase = "fixture";
  f.conversations.get(f.input.conversationId)!.ExpiresAt = new Date(0);
  await assert.rejects(f.service.send(f.actor, f.input), { code: "AgentConversationExpired" });
  await f.service.clear(f.actor, f.input.conversationId);
  assert.equal(f.messages.size, 0); assert.equal(f.state.calls.length, 1);
});

for (const change of ["revoke", "principal", "snapshot", "clear", "provider"] as const) {
  it(`withholds ${change} results and never resubmits the failed request`, async context => {
    const f = fixture(context);
    f.state.answer = async () => {
      if (change === "revoke") f.state.actor = { ...f.actor, IsPlatformAdmin: false };
      if (change === "principal") f.pins.PlatformAgentObjectId = randomUUID();
      if (change === "snapshot") f.state.snapshotId = randomUUID();
      if (change === "clear") f.conversations.delete(f.input.conversationId);
      if (change === "provider") throw new Error("Private provider details");
      return "Must not escape";
    };
    await assert.rejects(f.service.send(f.actor, f.input));
    assert.equal(f.messages.get(f.input.requestId)?.Answer, null);
    f.state.actor = f.actor;
    await assert.rejects(f.service.send(f.actor, f.input));
    assert.equal(f.state.calls.length, 1);
  });
}

it("serializes simultaneous questions across conversations and never replays a pending request", async context => {
  const f = fixture(context);
  let release!: () => void, started!: () => void;
  const active = new Promise<void>(resolve => { started = resolve; });
  f.state.answer = async () => { started(); await new Promise<void>(resolve => { release = resolve; }); return "Done"; };
  const first = f.service.send(f.actor, f.input);
  await active;
  try {
    await assert.rejects(f.service.send(f.actor, f.input), { code: "AgentRequestUnconfirmed" });
    await assert.rejects(f.service.send(f.actor, { ...f.input, conversationId: randomUUID(), requestId: randomUUID() }), { code: "AgentRequestPending" });
    assert.equal(f.state.calls.length, 1);
  } finally { release(); await first; }
});
