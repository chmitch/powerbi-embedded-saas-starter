import { it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { askFabricAgent } from "../src/fabric-agent.js";

it("uses the MCP initialize/discover/call flow with backend-only auth, dynamically discovers the question argument and escapes no endpoints", async context => {
  const workspace = randomUUID(), agent = randomUUID(), calls: string[] = [];
  context.mock.method(globalThis, "fetch", async (input, init) => {
    assert.equal(String(input), `https://api.fabric.microsoft.com/v1/mcp/workspaces/${workspace}/dataagents/${agent}/agent`);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer test-only-token"); assert.equal(init?.redirect, "error");
    if (init?.method === "GET") return new Response(null, { status: 405 });
    if (init?.method === "DELETE") {
      assert.equal(headers.get("mcp-session-id"), "isolated-test-session"); calls.push("terminate");
      return new Response(null, { status: 204 });
    }
    const body = JSON.parse(String(init?.body));
    calls.push(body.method);
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    let result: unknown;
    if (body.method === "initialize") result = { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
    else if (body.method === "tools/list") result = { tools: [{ name: "published_metadata_agent", inputSchema: {
      type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] } }] };
    else {
      assert.equal(body.method, "tools/call"); assert.equal(body.params.name, "published_metadata_agent");
      assert.deepEqual(body.params.arguments, { prompt: "Which reports are unused?" });
      result = { content: [{ type: "text", text: "Two reports have no completed renders." }] };
    }
    return Response.json({ jsonrpc: "2.0", id: body.id, result },
      body.method === "initialize" ? { headers: { "mcp-session-id": "isolated-test-session" } } : undefined);
  });
  assert.equal(await askFabricAgent(workspace, agent, "test-only-token", "Which reports are unused?"), "Two reports have no completed renders.");
  assert.deepEqual(calls, ["initialize", "notifications/initialized", "tools/list", "tools/call", "terminate"]);
});

it("refuses ambiguous tool schemas and does not replay a failed MCP request or expose upstream diagnostics", async context => {
  let invoked = 0;
  context.mock.method(globalThis, "fetch", async (_input, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (body.method === "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {
      protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
    if (body.method === "tools/list") return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
    invoked++; throw new Error("sensitive upstream detail");
  });
  await assert.rejects(askFabricAgent(randomUUID(), randomUUID(), "test", "question"), { code: "AgentToolsChanged" });
  assert.equal(invoked, 0);
  context.mock.restoreAll();
  context.mock.method(globalThis, "fetch", async () => { invoked++; throw new Error("sensitive upstream detail"); });
  await assert.rejects(askFabricAgent(randomUUID(), randomUUID(), "test", "question"),
    error => (error as { code: string }).code === "AgentUnavailable" && !(error as Error).message.includes("sensitive"));
  assert.equal(invoked, 1);
});
