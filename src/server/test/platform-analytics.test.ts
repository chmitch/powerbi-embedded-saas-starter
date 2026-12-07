import { it, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sql from "mssql";
import { ClientSecretCredential } from "@azure/identity";
import { config } from "../src/config.js";
import type { Repository } from "../src/repository.js";
import type { AzureServices } from "../src/azure.js";
import type { Executor, Params } from "../src/db.js";
import { platformAnalyticsConfigured, platformViews, PlatformAnalytics, refreshPlatformSnapshot, setupPlatformAnalyticsSecurity } from "../src/platform-analytics.js";
import { assertNotManagementResource } from "../src/domain.js";
import { initializePlatformAgentCredential } from "../src/platform-agent-credential.js";

const pins = { ...config, DirectoryTenantId: randomUUID(), PlatformAgentWorkspaceId: randomUUID(), PlatformAgentClientId: randomUUID(),
  PlatformAgentObjectId: randomUUID(), PlatformAgentSecretName: "platform-credential",
  PlatformAnalyticsReaderGroupId: randomUUID(), PlatformAnalyticsReaderGroupName: "platform-readers",
  AnalyticsReaderGroupName: "tenant-readers", AnalyticsReaderGroupId: randomUUID(),
  AnalyticsEndpointId: randomUUID(), AnalyticsSqlServer: "test.datawarehouse.fabric.microsoft.com", AnalyticsSqlDatabase: "test" };

it("rejects incomplete or shared platform identity/workspace/group/credential boundaries and protects its workspace", () => {
  assert.equal(platformAnalyticsConfigured(config), false);
  for (const changed of [{ PlatformAgentObjectId: "" }, { AgentWorkspaceId: pins.PlatformAgentWorkspaceId },
    { ManagementWorkspaceId: pins.PlatformAgentWorkspaceId }, { RuntimeManagedIdentityClientId: pins.PlatformAgentClientId },
    { WebClientSecretName: pins.PlatformAgentSecretName }, { AnalyticsReaderGroupId: pins.PlatformAnalyticsReaderGroupId },
    { AnalyticsReaderGroupName: pins.PlatformAnalyticsReaderGroupName }]) {
    assert.throws(() => platformAnalyticsConfigured({ ...pins, ...changed }));
  }
  assert.throws(() => assertNotManagementResource(pins.PlatformAgentWorkspaceId, randomUUID(), randomUUID(), pins.PlatformAgentWorkspaceId));
});

it("materializes only fleet metadata and UTC daily aggregates, preserves a stable version/time and advances it when data changes", async () => {
  const statements: string[] = [], payloads: Params[] = [];
  const tenantId = randomUUID();
  const tenants = [{ tenantId, tenantName: "Tenant one", status: "Ready", hasWorkspace: true, lastCheckedAt: null, users: 3, reports: 2 }];
  const daily = [{ tenantId, dayUtc: "2028-02-29", requests: 4, failedRequests: 1, unconfirmedRequests: 1,
    completedRenders: 2, totalDurationMs: "1234567890123" }];
  let saved: { SnapshotId: string; ComputedAt: Date } | undefined;
  const query = async <T>(text: string, p: Params = {}): Promise<T[]> => {
    statements.push(text);
    if (text.startsWith("SELECT t.Id")) return tenants as T[];
    if (text.startsWith("SELECT TenantId AS")) {
      assert.equal((p.start as Date).toISOString(), "2027-03-02T00:00:00.000Z");
      assert.equal((p.until as Date).toISOString(), "2028-03-02T00:00:00.000Z");
      return daily as T[];
    }
    if (text.startsWith("SELECT SnapshotId")) return (saved ? [saved] : []) as T[];
    if (text.startsWith("DELETE")) { payloads.push(p); saved = { SnapshotId: String(p.snapshotId), ComputedAt: p.computedAt as Date }; }
    return [];
  };
  const repo = { db: { transaction: <T>(work: (tx: Executor) => Promise<T>) => work({ query }) } } as Repository;
  const now = new Date("2028-03-01T10:00:00Z");
  const first = await refreshPlatformSnapshot(repo, now), second = await refreshPlatformSnapshot(repo, now);
  assert.deepEqual(first, second); assert.equal(payloads.length, 1);
  assert.equal(JSON.parse(String(payloads[0]!.daily))[0].totalDurationMs, "1234567890123");
  assert.ok(statements.some(text => text.includes("sp_getapplock")));
  const reads = statements.filter(text => text.startsWith("SELECT t.Id") || text.startsWith("SELECT TenantId AS")).join("\n");
  assert.doesNotMatch(reads, /UserDisplayName|ReportName|ReadinessJson|LastIssue|SecretName|DirectoryId|ObjectId/);
  assert.match(reads, /Status='Failed'/); assert.match(reads, /Status IN \('Requested','Authorized'\)/);
  assert.match(reads, /SUM\(CONVERT\(bigint,r.DurationMs\)\)/);
  tenants[0]!.users = 4;
  assert.notEqual((await refreshPlatformSnapshot(repo, now)).snapshotId, first.snapshotId);
  assert.equal(payloads.length, 2);
});

function endpoint(context: TestContext) {
  const snapshot = { snapshotId: randomUUID(), computedAt: new Date().toISOString(), from: "2026-01-01", through: "2026-12-31", tenantRows: 2, dailyRows: 4 };
  const state = { writes: [] as string[], missing: false, matched: 1, broad: false, denied: true, denialNumber: 229,
    replicated: true, current: snapshot.snapshotId, reused: false, secrets: 0, sameOwner: true };
  context.mock.method(sql.ConnectionPool.prototype, "connect", async function () { return this; });
  context.mock.method(sql.ConnectionPool.prototype, "close", async () => {});
  context.mock.method(sql.ConnectionPool.prototype, "request", () => {
    const request = { input: () => request, query: async (text: string) => {
      let recordset: unknown[] = [];
      if (text === "SELECT DB_NAME() AS name") recordset = [{ name: pins.AnalyticsSqlDatabase }];
      else if (text.startsWith("SELECT OBJECT_ID")) recordset = [{ id: state.missing ? null : 1 }];
      else if (text.includes("FROM sys.schemas")) recordset = [{ matched: state.sameOwner ? 1 : 0 }];
      else if (text.includes("SUSER_SID()")) recordset = [{ matched: state.matched, databaseControl: state.broad ? 1 : 0, schemaAlter: 0 }];
      else if (text.includes("CROSS JOIN")) recordset = Array.from({ length: 15 }, () => ({ allowed: 0 }));
      else if (text.startsWith("SELECT TOP(1)")) {
        if (state.denied) throw { number: state.denialNumber, message: "Denied" };
      } else if (text.includes("FROM platform_analytics.Snapshot")) recordset = [{
        snapshotId: state.replicated ? snapshot.snapshotId : randomUUID(), ComputedAt: new Date(snapshot.computedAt),
        fromDate: snapshot.from, throughDate: snapshot.through,
      }];
      else if (text.includes("COUNT(*)")) recordset = [{ rows: text.includes(".Tenants") ? snapshot.tenantRows : snapshot.dailyRows,
        matched: text.includes(".Tenants") ? snapshot.tenantRows : snapshot.dailyRows }];
      else state.writes.push(text);
      return { recordset };
    } };
    return request as unknown as sql.Request;
  });
  context.mock.method(ClientSecretCredential.prototype, "getToken", async scope => {
    assert.equal(scope, "https://database.windows.net/.default");
    return { token: "platform-only", expiresOnTimestamp: Date.now() + 60_000 };
  });
  const repo = { db: { read: async (text: string) => text.includes("app.AnalyticsPrincipalTenants") ?
    state.reused ? [{ Id: randomUUID() }] : [] : [{ SnapshotId: state.current }] } } as unknown as Repository;
  const azure = { config: pins, secret: async (name: string) => {
    assert.equal(name, pins.PlatformAgentSecretName); state.secrets++; return "test-only-secret";
  }, runtime: { getToken: () => assert.fail("No shared identity fallback") } } as unknown as AzureServices;
  return { state, snapshot, service: new PlatformAnalytics(repo, azure),
    credential: { getToken: async () => ({ token: "operator-only", expiresOnTimestamp: Date.now() + 60_000 }) } };
}

it("grants exactly three aggregate views and denies raw/tenant-detail reads and modifications without changing tenant RLS", async context => {
  const f = endpoint(context);
  await setupPlatformAnalyticsSecurity(pins, f.credential);
  assert.equal(f.state.writes.filter(text => text.startsWith("GRANT")).length, 3);
  assert.ok(f.state.writes.includes("DENY SELECT ON SCHEMA::app TO [platform-readers]"));
  assert.ok(f.state.writes.includes("DENY SELECT ON SCHEMA::analytics TO [platform-readers]"));
  assert.ok(f.state.writes.includes("DENY SELECT ON SCHEMA::platform_analytics TO [tenant-readers]"));
  assert.ok(f.state.writes.includes("DENY SELECT ON OBJECT::app.PlatformAgentMessages TO [tenant-readers]"));
  assert.ok(f.state.writes.includes("DENY INSERT,UPDATE,DELETE,EXECUTE,ALTER ON SCHEMA::app TO [platform-readers]"));
  assert.doesNotMatch(f.state.writes.join("\n"), /CREATE SECURITY POLICY|ALTER SECURITY POLICY|DROP|IS_MEMBER|SESSION_CONTEXT/);
  assert.doesNotMatch(Object.values(platformViews).join("\n"), /app\.(Users|Content|ReportRequests|ReportRenders)|UserId|ReportId|ReportName|Secret/);
});

it("refuses security setup until every platform table has replicated, before granting any reads", async context => {
  const f = endpoint(context); f.state.missing = true;
  await assert.rejects(setupPlatformAnalyticsSecurity(pins, f.credential), { code: "AnalyticsReplicationPending" });
  assert.equal(f.state.writes.length, 0);
  f.state.missing = false; f.state.sameOwner = false;
  await assert.rejects(setupPlatformAnalyticsSecurity(pins, f.credential), { code: "PlatformAnalyticsBoundaryInvalid" });
  assert.equal(f.state.writes.filter(text => text.startsWith("GRANT")).length, 0);
});

it("verifies the real dedicated principal, explicit raw/detail denials and a consistent mirrored snapshot", async context => {
  const f = endpoint(context);
  await f.service.verify(f.snapshot);
  f.state.replicated = false;
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformSnapshotPending" });
  f.state.replicated = true; f.state.current = randomUUID();
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformSnapshotPending" });
});

it("does not mistake an empty read, missing table or privileged/wrong/tenant identity for isolation", async context => {
  const f = endpoint(context);
  f.state.denied = false;
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformAnalyticsBoundaryInvalid" });
  f.state.denied = true; f.state.denialNumber = 208;
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformAnalyticsBoundaryInvalid" });
  f.state.denialNumber = 229; f.state.matched = 0;
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformAnalyticsBoundaryInvalid" });
  f.state.matched = 1; f.state.broad = true;
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformAnalyticsBoundaryInvalid" });
  f.state.broad = false; f.state.reused = true;
  const before = f.state.secrets;
  await assert.rejects(f.service.verify(f.snapshot), { code: "PlatformAnalyticsBoundaryInvalid" });
  assert.equal(f.state.secrets, before);
});

it("creates platform credentials only for the pinned app inside Azure and preserves an ambiguously committed Key Vault write", async context => {
  const objectId = randomUUID(), keyId = randomUUID(), calls: string[] = [];
  const c = { ...pins, KeyVaultUri: "https://test.vault.azure.net", RuntimeManagedIdentityClientId: randomUUID(),
    ProvisioningManagedIdentityClientId: randomUUID() };
  let stored = false, clientId = c.PlatformAgentClientId;
  const services = { provisioner: { getToken: async () => ({ token: "test-only", expiresOnTimestamp: Date.now() + 60_000 }) },
    secretWriter: {
      getSecret: async () => { if (!stored) throw { code: "SecretNotFound" }; return { value: "unit-test-only" }; },
      setSecret: async (name: string) => { assert.equal(name, c.PlatformAgentSecretName); stored = true; throw new Error("Ambiguous write"); },
    } } as unknown as Pick<AzureServices, "secretWriter" | "provisioner">;
  context.mock.method(globalThis, "fetch", async (input, options) => {
    calls.push(`${options?.method ?? "GET"} ${String(input)}`);
    return Response.json(String(input).endsWith("/addPassword") ? { keyId, secretText: "unit-test-only" } : { id: objectId, appId: clientId });
  });
  clientId = randomUUID();
  await assert.rejects(initializePlatformAgentCredential(c, objectId, services));
  assert.equal(calls.length, 1);
  clientId = c.PlatformAgentClientId;
  await initializePlatformAgentCredential(c, objectId, services);
  assert.equal(calls.filter(call => call.includes("/addPassword")).length, 1);
  assert.ok(!calls.some(call => call.includes("/removePassword")));
  await initializePlatformAgentCredential(c, objectId, services);
  assert.equal(calls.length, 3);
});
