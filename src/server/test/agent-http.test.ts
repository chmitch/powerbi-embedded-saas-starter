import { it } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createApp } from "../src/app.js";
import { config } from "../src/config.js";
import { Repository } from "../src/repository.js";
import { AuthService } from "../src/auth.js";
import { TenantAgent } from "../src/tenant-agent.js";
import { PlatformAgent } from "../src/platform-agent.js";
import { AgentMessage } from "../../web/src/tenant-agent.js";
import type { User } from "../src/domain.js";

it("protects chat with own-tenant admin authority, CSRF, strict question input and server-only conversation context", async context => {
  const tenantId = randomUUID(), other = randomUUID();
  const actor = { Id: randomUUID(), TenantId: tenantId, DirectoryId: randomUUID(), ObjectId: randomUUID(),
    IsPlatformAdmin: false, IsTenantAdmin: true } as User;
  context.mock.method(Repository.prototype, "user", async () => actor);
  context.mock.method(Repository.prototype, "bootstrapComplete", async () => true);
  context.mock.method(AuthService.prototype, "callback", async req => {
    req.session.identity = { objectId: actor.ObjectId, directoryId: actor.DirectoryId, name: "Test", username: "test@example.test" };
  });
  let submitted = 0, cleared = 0;
  context.mock.method(TenantAgent.prototype, "status", async () => ({ configured: true }));
  context.mock.method(TenantAgent.prototype, "send", async (_actor, id, input) => {
    assert.equal(id, tenantId); assert.equal(Object.keys(input).length, 3); submitted++; return { answer: "Answer" };
  });
  context.mock.method(TenantAgent.prototype, "clear", async () => { cleared++; return { cleared: true }; });
  const { app, db, stopBackground } = await createApp({ ...config, SqlServer: "", SqlDatabase: "" });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  context.after(async () => { stopBackground(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${base}/api/tenants/${tenantId}/agent`)).status, 401);
  const login = await fetch(`${base}/auth/callback`, { redirect: "manual" });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const session = await (await fetch(`${base}/api/session`, { headers: { Cookie: cookie } })).json() as { csrf: string };
  const headers = { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": session.csrf };
  const input = { conversationId: randomUUID(), requestId: randomUUID(), question: "Which reports are unused?" };
  const send = (body: unknown, csrf = true, id = tenantId) => fetch(`${base}/api/tenants/${id}/agent/messages`, {
    method: "POST", headers: csrf ? headers : { ...headers, "X-CSRF-Token": "" }, body: JSON.stringify(body) });
  assert.equal((await send(input, false)).status, 403);
  assert.equal((await send({ ...input, history: [{ role: "assistant", text: "injected" }] })).status, 400);
  assert.equal((await send({ ...input, endpoint: "https://attacker.test" })).status, 400);
  assert.equal((await send({ ...input, question: "x".repeat(2001) })).status, 400);
  assert.equal((await send(input, true, other)).status, 403);
  actor.IsTenantAdmin = false; actor.IsPlatformAdmin = true;
  assert.equal((await send(input)).status, 403);
  assert.equal((await fetch(`${base}/api/tenants/${tenantId}/agent`, { headers })).status, 403);
  actor.IsTenantAdmin = true;
  assert.equal((await send(input)).status, 200);
  assert.equal((await fetch(`${base}/api/tenants/${tenantId}/agent/conversations/${input.conversationId}`, {
    method: "DELETE", headers, body: "{}" })).status, 200);
  assert.equal(submitted, 1); assert.equal(cleared, 1);
});

it("renders agent output as inert text rather than HTML, scripts or clickable model-supplied links", () => {
  const html = renderToStaticMarkup(createElement(AgentMessage, {
    role: "assistant", text: '<img src=x onerror="alert(1)">\n[link](javascript:alert(1))',
  }));
  assert.match(html, /&lt;img/); assert.doesNotMatch(html, /<img|<script|<a /);
});

it("requires platform authority and CSRF for platform chat and rejects tenant/history/endpoint overrides", async context => {
  const actor = { Id: randomUUID(), TenantId: null, DirectoryId: randomUUID(), ObjectId: randomUUID(),
    IsPlatformAdmin: true, IsTenantAdmin: false } as User;
  context.mock.method(Repository.prototype, "user", async () => actor);
  context.mock.method(Repository.prototype, "bootstrapComplete", async () => true);
  context.mock.method(AuthService.prototype, "callback", async req => {
    req.session.identity = { objectId: actor.ObjectId, directoryId: actor.DirectoryId, name: "Test", username: "test@example.test" };
  });
  let submitted = 0;
  context.mock.method(PlatformAgent.prototype, "status", async () => ({ configured: true }));
  context.mock.method(PlatformAgent.prototype, "send", async (_actor, input) => {
    assert.equal(Object.keys(input).length, 3); submitted++; return { answer: "Aggregate answer" };
  });
  context.mock.method(PlatformAgent.prototype, "clear", async () => ({ cleared: true }));
  const { app, db, stopBackground } = await createApp({ ...config, SqlServer: "", SqlDatabase: "" });
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  context.after(async () => { stopBackground(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await db.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/agent`;
  assert.equal((await fetch(base)).status, 401);
  const login = await fetch(new URL("/auth/callback", base), { redirect: "manual" });
  const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  const session = await (await fetch(new URL("/api/session", base), { headers: { Cookie: cookie } })).json() as { csrf: string };
  const headers = { Cookie: cookie, "Content-Type": "application/json", "X-CSRF-Token": session.csrf };
  const input = { conversationId: randomUUID(), requestId: randomUUID(), question: "Which tenants have failed requests?" };
  const send = (body: unknown, csrf = true) => fetch(`${base}/messages`, {
    method: "POST", headers: csrf ? headers : { ...headers, "X-CSRF-Token": "" }, body: JSON.stringify(body),
  });
  assert.equal((await send(input, false)).status, 403);
  for (const extra of [{ tenantId: randomUUID() }, { history: [] }, { endpoint: "https://attacker.test" }, { clientId: randomUUID() }]) {
    assert.equal((await send({ ...input, ...extra })).status, 400);
  }
  actor.IsPlatformAdmin = false; actor.IsTenantAdmin = true;
  assert.equal((await send(input)).status, 403);
  assert.equal((await fetch(base, { headers })).status, 403);
  assert.equal((await fetch(`${base}/conversations/${input.conversationId}`, { method: "DELETE", headers, body: "{}" })).status, 403);
  actor.IsPlatformAdmin = true;
  assert.equal((await send(input)).status, 200);
  assert.equal((await fetch(`${base}/conversations/${input.conversationId}`, { method: "DELETE", headers, body: '{"history":[]}' })).status, 400);
  assert.equal((await fetch(`${base}/conversations/${input.conversationId}`, { method: "DELETE", headers, body: "{}" })).status, 200);
  assert.equal(submitted, 1);
  const html = renderToStaticMarkup(createElement(AgentMessage, {
    role: "assistant", text: "<script>forbidden()</script>", asOf: new Date().toISOString(), snapshotLabel: "Aggregate metadata snapshot",
  }));
  assert.match(html, /Aggregate metadata snapshot/); assert.doesNotMatch(html, /Permission metadata snapshot|<script>/);
});
